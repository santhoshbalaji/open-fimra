"""Synthetic GRIB2, byte-range, replay and revision storage checks."""

import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch

import numpy as np
import psycopg
from osgeo import gdal, osr
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from fire_event_weather import event_weather, pass_sample, rain_window, refresh_window, wind
from gfs_weather import (
    EAST, HOUR, NORTH, PRODUCT, SHAPE, SOUTH, SOURCE_URL_PATTERN, STEP, WEST, DiskCache, Nodd,
)
from publication_event_inputs import event_season_start

CYCLE = datetime(2026, 1, 10, 6, tzinfo=UTC)
LON, LAT = 78.125, 21.125


def add_weather_revision(db, event_id, revision, at, tier, last_seen):
    if revision == 1:
        db.execute("""
            INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
            VALUES (%s, 'calibration-v1', repeat('a', 64), 1)
        """, (event_id,))
    db.execute("""
        INSERT INTO fire_event_revisions (event_id, revision, summary, changed_fields, reason, input_watermark)
        VALUES (%s, %s, %s, ARRAY['fixture'], 'initial', '{}')
    """, (event_id, revision, Jsonb({"tier": tier, "last_seen": last_seen.isoformat()})))
    if revision > 1:
        db.execute("UPDATE fire_events SET current_revision = %s WHERE event_id = %s", (revision, event_id))
    db.execute("INSERT INTO fire_event_products VALUES (%s, %s, repeat('b', 64), '{}', '[]', '{}')",
               (event_id, revision))
    db.execute("""
        INSERT INTO fire_event_pass_metrics
            (event_id, revision, pass_key, observed_at, satellite, viirs_count, footprint_methods, footprint)
        VALUES (%s, %s, 'fixture-pass', %s, 'fixture', 1, ARRAY['fixture'],
                ST_Multi(ST_MakeEnvelope(78.1, 21.1, 78.15, 21.15, 4326)))
    """, (event_id, revision, at))


def seed_weather_scope(db, now):
    start = event_season_start(now, "season-large")
    old = start - timedelta(hours=1)
    large, recent, small = ("IN-2082-" + letter * 26 for letter in "ABC")
    add_weather_revision(db, large, 1, old, "tracked", old)
    add_weather_revision(db, large, 2, old, "large", old)
    add_weather_revision(db, recent, 1, start, "tracked", start)
    add_weather_revision(db, small, 1, old, "tracked", old)
    return start, old, {(large, 1), (large, 2), (recent, 1)}, small


def grib_message(init, lead, parameter, value, *, start=None):
    codes = {
        "UGRD": (2, 2, 103, 10), "VGRD": (2, 3, 103, 10), "TMP": (0, 0, 103, 2),
        "RH": (1, 1, 103, 2), "APCP": (1, 8, 1, 0), "PRES": (3, 0, 1, 0),
    }
    category, number, surface, level = codes[parameter]
    pds = [category, number, 2, 0, 0, 0, 0, 1, lead if start is None else start,
           surface, 0, level, 255, 0, 0]
    template = 0
    if start is not None:
        valid = init + lead * HOUR
        pds += [valid.year, valid.month, valid.day, valid.hour, 0, 0, 1, 0, 1, 2, 1, lead - start, 255, 0]
        template = 8
    height, width = SHAPE
    ds = gdal.GetDriverByName("MEM").Create("", width + 2, height + 2, 1, gdal.GDT_Float32)
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(4326)
    ds.SetSpatialRef(srs)
    ds.SetGeoTransform((WEST - 1.5 * STEP, STEP, 0, NORTH + 1.5 * STEP, 0, -STEP))
    cells = np.full((height + 2, width + 2), value, dtype=np.float32)
    if parameter == "UGRD":
        # West and east neighbors point across north on either side of 0°.
        cells[:, 1::2] *= -1
    ds.GetRasterBand(1).WriteArray(cells)
    path = "/vsimem/gfs-fixture.grib2"
    with gdal.ExceptionMgr():
        gdal.GetDriverByName("GRIB").CreateCopy(path, ds, options=[
            "IDS_CENTER=7", f"IDS_REF_TIME={init.isoformat().replace('+00:00', 'Z')}",
            f"PDS_PDTN={template}", f"PDS_TEMPLATE_ASSEMBLED_VALUES={' '.join(map(str, pds))}",
            "DATA_ENCODING=SIMPLE_PACKING",
        ]).Close()
    payload = gdal.VSIGetMemFileBuffer_unsafe(path).tobytes()
    gdal.Unlink(path)
    return payload


class GribFixture(unittest.TestCase):
    def setUp(self):
        self.objects = {}
        self.ranges = []
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_HEAD(self):
                self.serve()

            def do_GET(self):
                self.serve()

            def serve(self):
                if self.path not in fixture.objects:
                    self.send_error(404)
                    return
                body, modified = fixture.objects[self.path]
                size = len(body)
                requested = self.headers.get("Range")
                if requested:
                    first, last = map(int, requested.removeprefix("bytes=").split("-"))
                    fixture.ranges.append((self.path, first, last, self.headers.get("If-Match")))
                    body = body[first:last + 1]
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {first}-{last}/{size}")
                else:
                    self.send_response(200)
                self.send_header("Last-Modified", format_datetime(modified, usegmt=True))
                self.send_header("ETag", '"synthetic"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command == "GET":
                    self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.nodd = Nodd(DiskCache(self.directory), CYCLE - 4 * timedelta(days=1),
                         f"http://127.0.0.1:{server.server_port}/{{cycle:%Y%m%d%H}}-{{lead:03d}}")

    def add_asset(self, init, lead, modified, *, index_modified=None, temperature=31, rain=(), surface=False):
        path = f"/{init:%Y%m%d%H}-{lead:03d}"
        fields = [("PRES", "surface", 101000, None)]
        if surface:
            fields += [("UGRD", "10 m above ground", 4, None), ("VGRD", "10 m above ground", -12, None),
                       ("TMP", "2 m above ground", temperature, None), ("RH", "2 m above ground", 52, None)]
        fields += [("APCP", "surface", amount, start) for start, amount in rain]
        body = bytearray()
        lines = []
        for n, (parameter, level, value, start) in enumerate(fields, 1):
            period = (f"{start}-{lead} hour acc fcst" if start is not None
                      else (f"{lead} hour fcst" if lead else "anl"))
            lines.append(f"{n}:{len(body)}:d={init:%Y%m%d%H}:{parameter}:{level}:{period}:\n")
            body.extend(grib_message(init, lead, parameter, value, start=start))
        self.objects[path] = (bytes(body), modified)
        self.objects[path + ".idx"] = ("".join(lines).encode(), index_modified or modified)
        return path


class WeatherRulesTest(GribFixture):
    def test_ranges_spatial_vector_interpolation_and_provenance(self):
        when = CYCLE + HOUR / 2
        prior = CYCLE - 6 * HOUR
        first_path = self.add_asset(prior, 6, when - HOUR, surface=True, temperature=30)
        second_path = self.add_asset(prior, 7, when - HOUR, surface=True, temperature=34)
        first, last = pass_sample(self.nodd, when, LON, LAT)
        speed, direction = wind(last)
        self.assertAlmostEqual(speed, 12)
        self.assertAlmostEqual(direction, 0)
        self.assertAlmostEqual(last["temperature"], 32, places=3)
        self.assertEqual([source.lead for source in first], [6, 7])

        summary, provenance = event_weather(self.nodd, [
            {"pass_key": "fixture-pass", "observed_at": when, "lon": LON, "lat": LAT},
        ])
        self.assertEqual(summary["wind_from"], {"start_deg": 0, "clockwise_span_deg": 0})
        self.assertEqual(summary["rh_min_pct"], 52)
        self.assertEqual(summary["temperature_max_c"], 32)
        self.assertIsNone(summary["rain_24h_mm"])
        self.assertEqual(provenance["product"], PRODUCT)
        self.assertEqual(provenance["source_url_pattern"], SOURCE_URL_PATTERN)
        self.assertEqual(provenance["passes"], {"fixture-pass": [0, 1]})
        self.assertEqual(provenance["sources"][0], {
            "cycle_at": prior.isoformat(), "valid_at": CYCLE.isoformat(), "lead_hours": 6,
            "available_at": (when - HOUR).isoformat(), "kind": "forecast", "etag": '"synthetic"',
        })
        self.assertEqual(provenance["sources"][1]["valid_at"], (CYCLE + HOUR).isoformat())
        self.assertEqual(len(self.ranges), 8)
        self.assertEqual({row[0] for row in self.ranges}, {first_path, second_path})
        self.assertTrue(all(first_byte > 0 and last_byte >= first_byte and etag == '"synthetic"'
                            for _, first_byte, last_byte, etag in self.ranges))
        self.assertLess(self.nodd.grib_bytes, sum(len(self.objects[path][0]) for path in (first_path, second_path)))

    def test_choose_shortest_lead_with_both_objects_available(self):
        prior = CYCLE - 6 * HOUR
        self.add_asset(prior, 6, CYCLE - HOUR, surface=True)
        self.add_asset(CYCLE, 0, CYCLE + HOUR, index_modified=CYCLE + 2 * HOUR, surface=True)
        self.assertEqual(self.nodd.surface(CYCLE, CYCLE, LON, LAT)[0].lead, 6)
        self.assertEqual(self.nodd.surface(CYCLE, CYCLE + HOUR, LON, LAT)[0].lead, 6)
        asset, _ = self.nodd.surface(CYCLE, CYCLE + 2 * HOUR, LON, LAT)
        self.assertEqual(asset.provenance()["kind"], "analysis")
        self.assertEqual(asset.provenance()["available_at"], (CYCLE + 2 * HOUR).isoformat())

    def test_rain_uses_matching_periods_across_a_reset(self):
        published = CYCLE + HOUR
        self.add_asset(CYCLE, 5, published, rain=[(0, 6)])
        self.add_asset(CYCLE, 6, published, rain=[(0, 9)])
        self.add_asset(CYCLE, 7, published, rain=[(0, 11), (6, 2)])
        self.add_asset(CYCLE, 8, published, rain=[(0, 14), (6, 5)])
        as_of = CYCLE + 9 * HOUR
        first = self.nodd.rain(CYCLE + 5 * HOUR, CYCLE + 6 * HOUR, as_of, LON, LAT)
        reset = self.nodd.rain(CYCLE + 6 * HOUR, CYCLE + 7 * HOUR, as_of, LON, LAT)
        following = self.nodd.rain(CYCLE + 7 * HOUR, CYCLE + 8 * HOUR, as_of, LON, LAT)
        self.assertEqual((first[0], reset[0], following[0]), (3, 2, 3))
        self.assertEqual(reset[1], CYCLE + 6 * HOUR)
        self.assertIsNone(reset[3])
        self.assertEqual(following[3].lead, 7)

        total, periods = rain_window(self.nodd, CYCLE + 5 * HOUR, CYCLE + 8 * HOUR, as_of, LON, LAT,
                                     lambda asset: asset.lead)
        self.assertEqual(total, 8)
        self.assertEqual(periods, [
            {"accumulation_start_hour": 0, "end_source": 6, "subtract_source": 5},
            {"accumulation_start_hour": 6, "end_source": 8, "subtract_source": None},
        ])
        self.assertEqual(rain_window(self.nodd, CYCLE + 5 * HOUR, CYCLE + 9 * HOUR, as_of, LON, LAT,
                                     lambda asset: asset.lead), (None, []))

    def test_crop_bounds_and_disk_eviction(self):
        self.add_asset(CYCLE, 0, CYCLE, surface=True)
        self.assertIsNotNone(self.nodd.surface(CYCLE, CYCLE, EAST, SOUTH))
        self.assertIsNone(self.nodd.surface(CYCLE, CYCLE, EAST + STEP, SOUTH))
        with tempfile.TemporaryDirectory() as directory:
            cache = DiskCache(Path(directory), limit=8)
            cache.write("a.grid", b"a" * 4)
            cache.write("b.grid", b"b" * 4)
            self.assertEqual(cache.read("a.grid"), b"aaaa")
            cache.write("c.grid", b"c" * 4)
            self.assertIsNone(cache.read("b.grid"))
            self.assertEqual(cache.size, 8)

    def test_full_rain_windows_reference_archived_cycles_at_the_latest_pass(self):
        for offset in range(6, 73, 6):
            init = CYCLE - offset * HOUR
            self.add_asset(init, 6, init + 4 * HOUR, rain=[(0, 1)])
        summary, provenance = event_weather(self.nodd, [
            {"pass_key": "fixture-pass", "observed_at": CYCLE + HOUR / 2, "lon": LON, "lat": LAT},
        ])
        self.assertEqual(summary["rain_end_at"], CYCLE.isoformat())
        self.assertEqual((summary["rain_24h_mm"], summary["rain_72h_mm"]), (4, 12))
        self.assertEqual(len(provenance["sources"]), 12)
        self.assertEqual(len(provenance["rain"]["24"]), 4)
        self.assertEqual(len(provenance["rain"]["72"]), 12)


@unittest.skipUnless(os.getenv("FIMRA_EVENT_WEATHER_TEST") == "1", "requires a migrated test database")
class WeatherDatabaseTest(GribFixture):
    def test_scoped_backfill_and_unrestricted_live_path(self):
        with psycopg.connect(os.getenv("FIMRA_DATABASE_URL", ""), row_factory=dict_row, autocommit=True) as db:
            with db.transaction(force_rollback=True), patch("fire_event_weather.event_weather", return_value=({}, {})):
                season, before, expected, small = seed_weather_scope(db, CYCLE)
                self.assertEqual(refresh_window(db, self.nodd, before, season + HOUR, season_start=season), 3)
                rows = db.execute("SELECT event_id, revision FROM fire_event_weather WHERE event_id LIKE 'IN-2082-%'")
                self.assertEqual({(row["event_id"], row["revision"]) for row in rows}, expected)
                add_weather_revision(db, small, 2, season + HOUR, "large", season + HOUR)
                # The live watcher still samples its whole recent window.
                self.assertEqual(refresh_window(db, self.nodd, season, season + 2 * HOUR), 1)
                self.assertEqual(refresh_window(db, self.nodd, before, season, season_start=season), 1)

    def test_store_revision_context_once_with_passes_from_real_tables(self):
        event_id = "IN-2026-ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        self.add_asset(CYCLE, 0, CYCLE, surface=True)
        self.add_asset(CYCLE, 1, CYCLE, surface=True)
        with psycopg.connect(os.getenv("FIMRA_DATABASE_URL", ""), row_factory=dict_row, autocommit=True) as db:
            with db.transaction(force_rollback=True):
                db.execute("SET LOCAL TIME ZONE 'Asia/Kolkata'")
                db.execute("""
                    INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
                    VALUES (%s, 'calibration-v1', repeat('a', 64), 2)
                """, (event_id,))
                for rev in (1, 2):
                    db.execute("""
                        INSERT INTO fire_event_revisions (event_id, revision, summary, changed_fields, reason, input_watermark)
                        VALUES (%s, %s, '{}', ARRAY['fixture'], 'initial', '{}')
                    """, (event_id, rev))
                    db.execute("""
                        INSERT INTO fire_event_products VALUES (%s, %s, repeat('b', 64), '{}', '[]', '{}')
                    """, (event_id, rev))
                    db.execute("""
                        INSERT INTO fire_event_pass_metrics
                            (event_id, revision, pass_key, observed_at, satellite, viirs_count, footprint_methods, footprint)
                        VALUES (%s, %s, %s, %s, 'fixture', 1, ARRAY['fixture'],
                                ST_Multi(ST_MakeEnvelope(78.1, 21.1, 78.15, 21.15, 4326)))
                    """, (event_id, rev, "fixture-pass", CYCLE + (rev - 1) * HOUR))
                # max_batches caps the revisions one call visits, in key order.
                with patch("fire_event_weather.BATCH_SIZE", 1):
                    self.assertEqual(refresh_window(db, self.nodd, CYCLE, CYCLE + 2 * HOUR, max_batches=1), 1)
                self.assertEqual(refresh_window(db, self.nodd, CYCLE, CYCLE + 2 * HOUR), 1)
                self.assertEqual(refresh_window(db, self.nodd, CYCLE, CYCLE + 2 * HOUR), 0)
                rows = db.execute("""
                    SELECT revision, summary, provenance FROM fire_event_weather
                    WHERE event_id = %s ORDER BY revision
                """, (event_id,)).fetchall()
                self.assertEqual([row["revision"] for row in rows], [1, 2])
                self.assertEqual([row["summary"]["sample_count"] for row in rows], [1, 1])
                self.assertEqual([row["provenance"]["sources"][0]["kind"] for row in rows],
                                 ["analysis", "forecast"])


if __name__ == "__main__":
    unittest.main()
