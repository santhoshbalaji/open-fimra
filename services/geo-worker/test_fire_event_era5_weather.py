"""Synthetic ERA5-Land GRIB, CDS requests, event sampling and replay checks."""

import io
import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from itertools import product
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import eccodes
import numpy as np
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import era5_land as era
from fire_event_era5_weather import available_until, event_weather, refresh_window, sampling_batches, sampling_points
from fire_event_weather import summarize_passes
from gfs_weather import EAST, HOUR, NORTH, SOUTH, WEST
from publication_events import weather_product
from test_fire_event_weather import add_weather_revision, seed_weather_scope

PASS = datetime(2024, 3, 1, 6, 30, tzinfo=UTC)
POINT = 78.05, 21.05
EVENT_ID = "IN-2024-ABCDEFGHIJKLMNOPQRSTUVWXYZ"


def pass_row(at=PASS, point=POINT):
    return {"observed_at": at, "lon": point[0], "lat": point[1], "pass_key": at.isoformat()}


def message(at, param, values, expver="0001"):
    grib = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib1")
    try:
        eccodes.codes_set_key_vals(grib, {
            "Ni": era.WIDTH, "Nj": era.HEIGHT, "longitudeOfFirstGridPointInDegrees": WEST,
            "latitudeOfFirstGridPointInDegrees": NORTH, "longitudeOfLastGridPointInDegrees": EAST,
            "latitudeOfLastGridPointInDegrees": SOUTH, "iDirectionIncrementInDegrees": era.STEP,
            "jDirectionIncrementInDegrees": era.STEP, "scanningMode": 0,
            "dataDate": int(at.strftime("%Y%m%d")), "dataTime": at.hour * 100,
            "paramId": param, "experimentVersionNumber": expver,
        })
        eccodes.codes_set_values(grib, values)
        return eccodes.codes_get_message(grib)
    finally:
        eccodes.codes_release(grib)


def synthetic_samples(surface, rain):
    values, versions = {}, {}
    for slots, params in ((surface, era.SURFACE), (rain, (era.RAIN,))):
        for at, param in product(slots, params):
            number = {era.U: 3 if at.hour == 6 else -3, era.V: -4, era.TEMPERATURE: 293.15 + at.hour - 6,
                      era.DEWPOINT: 283.15, era.RAIN: (at.hour or 24) * .001}[param]
            values[at, param] = dict.fromkeys(slots[at], number)
            versions[at, param] = "0001" if at.hour == 6 else "0005"
    return values, versions


class Era5WeatherTests(unittest.TestCase):
    def test_batch_pass_limit_keeps_revisions_whole(self):
        rows = [{"event_id": "fixture", "revision": revision} for revision in (1, 1, 2, 2, 3)]
        batches = sampling_batches(iter(rows), 3)
        self.assertEqual(next(batches), {("fixture", 1): rows[:2]})
        self.assertEqual(next(batches), {("fixture", 2): rows[2:4], ("fixture", 3): rows[4:]})
        self.assertIsNone(next(batches, None))
        with self.assertRaisesRegex(ValueError, "exceeds the 3 pass batch limit"):
            next(sampling_batches(iter([rows[0]] * 4), 3))

    def test_exact_batches_across_month_end_and_field_cap(self):
        times = [datetime(2024, 2, 1, tzinfo=UTC) + offset * HOUR for offset in range(29 * 24 + 3)
                 if offset != 29 * 24 + 1]
        seen = set()
        for request, hours in era.requests_for(times, era.SURFACE):
            year, = request["year"]
            month, = request["month"]
            actual = {datetime.fromisoformat(f"{year}-{month}-{day}T{hour}+00:00")
                      for day, hour in product(request["day"], request["time"])}
            self.assertEqual(hours, actual)
            self.assertFalse(seen & actual)
            self.assertLessEqual(len(actual) * len(request["variable"]), era.MAX_FIELDS)
            self.assertEqual(request["area"], [38, 67, 6, 98])
            self.assertEqual(request["data_format"], "grib")
            seen.update(actual)
        self.assertEqual(seen, set(times))

    def test_bracket_wind_humidity_and_rain_across_leap_day(self):
        passes = [pass_row()]
        surface, rain = sampling_points({1: passes})
        self.assertEqual({at.hour for at in surface}, {6, 7})
        self.assertEqual(len(rain), 6)
        summary, provenance = event_weather(passes, *synthetic_samples(surface, rain))
        self.assertEqual(summary["sample_count"], 1)
        self.assertEqual(summary["wind_speed_min_m_s"], 4)
        self.assertEqual(summary["wind_from"], {"start_deg": 0, "clockwise_span_deg": 0})
        self.assertEqual(summary["temperature_max_c"], 20.5)
        self.assertAlmostEqual(summary["rh_min_pct"], 50.9, delta=.3)
        self.assertEqual(summary["rain_24h_mm"], 24)
        self.assertEqual(summary["rain_72h_mm"], 72)
        self.assertEqual(summary["rain_end_at"], "2024-03-01T06:00:00+00:00")
        sources = [provenance["sources"][index] for index in provenance["passes"][PASS.isoformat()]]
        self.assertEqual({field["expver"] for field in sources}, {"0001", "0005"})
        self.assertEqual(len(sources), 8)
        self.assertEqual(len(provenance["rain"]["72"]), 4)

    def test_midnight_rain_and_missing_surface_are_independent(self):
        at = PASS.replace(hour=0, minute=0)
        passes = [pass_row(at)]
        surface, rain = sampling_points({1: passes})
        self.assertEqual(list(surface), [at])
        self.assertEqual(len(rain), 3)
        values, versions = synthetic_samples(surface, rain)
        values[at, era.U][POINT] = None
        values[at - 2 * timedelta(days=1), era.RAIN][POINT] = None
        summary, provenance = event_weather(passes, values, versions)
        self.assertEqual(summary["sample_count"], 0)
        self.assertEqual(summary["rain_24h_mm"], 24)
        self.assertIsNone(summary["rain_72h_mm"])
        self.assertEqual(set(provenance["rain"]), {"24"})

    def test_cds_file_is_bilinearly_sampled_then_removed(self):
        at = PASS.replace(minute=0)
        cells = np.broadcast_to(np.arange(era.WIDTH, dtype=float), (era.HEIGHT, era.WIDTH)).ravel()
        body = b"".join(message(at, param, cells) for param in era.SURFACE)
        client = Mock()
        client.retrieve.return_value = SimpleNamespace(location="https://example.invalid/synthetic", content_length=len(body))
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(era, "urlopen", return_value=io.BytesIO(body)), patch.object(tempfile, "tempdir", directory):
                values, versions = era.sample_batches(client, {at: {POINT}}, {})
            self.assertEqual(list(Path(directory).iterdir()), [])
        client.retrieve.assert_called_once()
        dataset, request = client.retrieve.call_args.args
        self.assertEqual(dataset, "reanalysis-era5-land")
        self.assertEqual(request["time"], ["06:00"])
        self.assertAlmostEqual(values[at, era.U][POINT], 110.5)
        self.assertEqual(versions[at, era.TEMPERATURE], "0001")

    def test_missing_field_and_oversized_result_leave_no_file(self):
        client = Mock()
        result = SimpleNamespace(location="https://example.invalid/synthetic", content_length=0)
        client.retrieve.return_value = result
        with tempfile.TemporaryDirectory() as directory, patch.object(tempfile, "tempdir", directory):
            with patch.object(era, "urlopen", return_value=io.BytesIO(b"")):
                with self.assertRaisesRegex(ValueError, "missing a requested field"):
                    era.sample_batches(client, {PASS.replace(minute=0): {POINT}}, {})
            with patch.object(era, "urlopen", return_value=io.BytesIO(b"fake")), patch.object(era, "MAX_BYTES", 3):
                with self.assertRaisesRegex(RuntimeError, "512 MiB cap"):
                    era.sample_batches(client, {PASS.replace(minute=0): {POINT}}, {})
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_token_file_and_untrusted_client_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(era.cdsapi, "Client") as client:
            token_file = Path(directory) / "test-token"
            token_file.write_text("synthetic-token\n")
            self.assertEqual(era.open_client(token_file), client.return_value)
            self.assertEqual(client.call_args.kwargs["url"], "https://cds.climate.copernicus.eu/api")
            self.assertEqual(client.call_args.kwargs["key"], "synthetic-token")
            client.side_effect = ValueError("synthetic-token")
            with self.assertRaisesRegex(RuntimeError, "^Cannot initialize the CDS client$"):
                era.open_client(token_file)

    def test_availability_cutoff_and_single_source(self):
        self.assertEqual(available_until(datetime(2024, 3, 6, 10, tzinfo=UTC)),
                         datetime(2024, 3, 1, 23, tzinfo=UTC))
        gfs = summarize_passes(1, [{"u": 5, "v": 0, "rh": 10, "temperature": 30}])
        land = summarize_passes(1, [{"u": 4, "v": 2, "rh": 20, "temperature": 20}])
        self.assertEqual(weather_product({"era5_weather": None, "gfs_weather": gfs}, 2024)["source"], "noaa_gfs")
        selected = weather_product({"era5_weather": land, "gfs_weather": gfs}, 2024)
        self.assertEqual(selected["temperature_max_c"], 20)
        self.assertEqual(selected["source"], "era5_land")
        self.assertIn("information 2024", selected["credit"])


@unittest.skipUnless(os.getenv("FIMRA_EVENT_WEATHER_TEST") == "1", "requires a migrated test database")
class Era5DatabaseTest(unittest.TestCase):
    def test_scoped_backfill_commits_bounded_batches_and_recovers_on_retry(self):
        with psycopg.connect(os.getenv("FIMRA_DATABASE_URL", ""), row_factory=dict_row, autocommit=True) as db:
            with db.transaction(force_rollback=True):
                season, before, expected, small = seed_weather_scope(db, PASS)
                sample = Mock()

                def interrupt(_, *slots):
                    if sample.call_count > 1:
                        raise RuntimeError("interrupted")
                    return synthetic_samples(*slots)

                sample.side_effect = interrupt
                client = Mock()
                with (patch("fire_event_era5_weather.MAX_BATCH_PASSES", 2),
                      patch("fire_event_era5_weather.sample_batches", sample)):
                    with self.assertRaisesRegex(RuntimeError, "interrupted"):
                        refresh_window(db, client, before, season + HOUR, season_start=season)
                    self.assertEqual(sample.call_count, 2)
                    sample.side_effect = lambda _, *slots: synthetic_samples(*slots)
                    self.assertEqual(refresh_window(db, client, before, season + HOUR, season_start=season), 1)
                    rows = db.execute("""
                        SELECT event_id, revision FROM fire_event_era5_weather WHERE event_id LIKE 'IN-2082-%'
                    """)
                    self.assertEqual({(row["event_id"], row["revision"]) for row in rows}, expected)
                    add_weather_revision(db, small, 2, season + HOUR, "large", season + HOUR)
                    self.assertEqual(refresh_window(db, client, season, season + 2 * HOUR), 1)
                    self.assertEqual(refresh_window(db, client, before, season, season_start=season), 1)

    def test_replay_uses_latest_pass_and_keeps_ledger_and_gfs(self):
        with psycopg.connect(os.getenv("FIMRA_DATABASE_URL", ""), row_factory=dict_row, autocommit=True) as db:
            with db.transaction(force_rollback=True):
                db.execute("SET LOCAL TIME ZONE 'Asia/Kolkata'")
                db.execute("""
                    INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
                    VALUES (%s, 'calibration-v1', repeat('d', 64), 1)
                """, (EVENT_ID,))
                db.execute("""
                    INSERT INTO fire_event_revisions (event_id, revision, summary, changed_fields, reason, input_watermark)
                    VALUES (%s, 1, '{}', ARRAY['fixture'], 'initial', '{}')
                """, (EVENT_ID,))
                db.execute("INSERT INTO fire_event_products VALUES (%s, 1, repeat('b', 64), '{}', '[]', '{}')", (EVENT_ID,))
                for at in (PASS - timedelta(days=1), PASS):
                    db.execute("""
                        INSERT INTO fire_event_pass_metrics
                            (event_id, revision, pass_key, observed_at, satellite, viirs_count, footprint_methods, footprint)
                        VALUES (%s, 1, %s, %s, 'fixture', 1, ARRAY['fixture'],
                                ST_Multi(ST_MakeEnvelope(78, 21, 78.1, 21.1, 4326)))
                    """, (EVENT_ID, at.isoformat(), at))
                gfs = summarize_passes(1, [{"u": 5, "v": 0, "rh": 10, "temperature": 30}])
                db.execute("INSERT INTO fire_event_weather VALUES (%s, 1, %s, '{}')", (EVENT_ID, Jsonb(gfs)))
                beginning = PASS.replace(hour=0, minute=0)
                client = Mock()
                with patch("fire_event_era5_weather.sample_batches", side_effect=lambda _, *slots: synthetic_samples(*slots)):
                    self.assertEqual(refresh_window(db, client, beginning - timedelta(days=1), beginning), 0)
                    self.assertEqual(refresh_window(db, client, beginning, beginning + timedelta(days=1)), 1)
                    self.assertEqual(refresh_window(db, client, beginning, beginning + timedelta(days=1)), 0)
                row = db.execute("""
                    SELECT era.summary AS era5_weather, gfs.summary AS gfs_weather, e.current_revision
                    FROM fire_events e JOIN fire_event_era5_weather era ON (era.event_id, era.revision) = (e.event_id, 1)
                    JOIN fire_event_weather gfs ON (gfs.event_id, gfs.revision) = (era.event_id, era.revision)
                    WHERE e.event_id = %s
                """, (EVENT_ID,)).fetchone()
                self.assertEqual(row["era5_weather"]["sample_count"], 2)
                self.assertEqual(row["gfs_weather"], gfs)
                self.assertEqual(row["current_revision"], 1)
                self.assertEqual(weather_product(row, 2024)["source"], "era5_land")


if __name__ == "__main__":
    unittest.main()
