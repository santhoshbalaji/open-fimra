import csv
import io
import json
import math
import os
import unittest
from datetime import timedelta
from urllib.error import HTTPError

import h3
import psycopg
from shapely.geometry import Point, Polygon, box

from fire_pass_evidence import (GRACE, ReceiptWindow, coverage_wording, delivery_report, expected_passes,
                                expected_passes_batch, inventory_rows, pass_receipts, pass_receipts_batch,
                                point_inventory, refresh_deliveries)
from fire_pass_inventory import inventory_lock, poll_elements, refresh_inventory, save_elements
from fire_pass_validation import MATCH_MARGIN, validate
from fire_passes import predict
from orbit_elements import BY_NAME, availability, parse_element, parse_gp, utc
from orbit_prediction import (INDIA_BOUNDS, ascending_node, ground_point, local_scan, offset_point, orbits,
                              regional_pass)

# Public NOAA-20 GP data in OMM fields, from the existing CelesTrak TLE
# in apps/site/data/noaa20.tle. The detection/granule fixtures are synthetic.
GP = {
    "OBJECT_ID": "2017-073A", "EPOCH": "2026-11-26T21:27:00.768096",
    "MEAN_MOTION": 14.1955142, "ECCENTRICITY": 0.0001524, "INCLINATION": 98.7364,
    "RA_OF_ASC_NODE": 268.9866, "ARG_OF_PERICENTER": 116.9415, "MEAN_ANOMALY": 243.1917,
    "EPHEMERIS_TYPE": 0, "CLASSIFICATION_TYPE": "U", "NORAD_CAT_ID": 43013,
    "ELEMENT_SET_NO": 999, "REV_AT_EPOCH": 46755, "BSTAR": 3.3142e-05,
    "MEAN_MOTION_DOT": 2.6e-07, "MEAN_MOTION_DDOT": 0,
}
DAY = utc("2026-11-26")
SITE = (81.335, 20.455)
SYNTHETIC_GRANULE = (utc("2026-11-26T08:00:05"), utc("2026-11-26T08:01:25"))
SYNTHETIC_FOOTPRINT = ((81, 20.3), (81.6, 20.3), (81.6, 20.6), (81, 20.6))
OUTSIDE_SITE = (95, 20)


class PredictionTest(unittest.TestCase):
    def setUp(self):
        self.element = parse_element(GP)
        self.orbits = list(orbits([self.element], DAY, DAY + timedelta(days=1)))

    def test_csv_and_omm_json_have_same_digest(self):
        stream = io.StringIO()
        writer = csv.DictWriter(stream, fieldnames=GP)
        writer.writeheader()
        writer.writerow(GP)
        self.assertEqual(parse_gp(stream.getvalue())[0].digest, parse_gp(json.dumps([GP]))[0].digest)
        with self.assertRaisesRegex(ValueError, "REF_FRAME"):
            parse_element({**GP, "REF_FRAME": "ITRF"})

    def test_nominal_pass_matches_granule_time_and_footprint(self):
        morning = next(orbit for orbit in self.orbits if orbit.number == 46747)
        inventory = regional_pass(morning)
        scan = local_scan(morning, *SITE)
        self.assertEqual(scan.pass_id, "NOAA-20|VIIRS|orbit|46747")
        self.assertEqual(scan.day_night, "day")
        self.assertLess(SYNTHETIC_GRANULE[0], scan.time)
        self.assertLess(scan.time, SYNTHETIC_GRANULE[1])
        for point in SYNTHETIC_FOOTPRINT:
            corner_scan = local_scan(morning, *point)
            self.assertLess(SYNTHETIC_GRANULE[0], corner_scan.time)
            self.assertLess(corner_scan.time, SYNTHETIC_GRANULE[1])
        self.assertIsNone(local_scan(morning, *OUTSIDE_SITE))
        self.assertLess(inventory.start, scan.start)
        self.assertLess(scan.end, inventory.end)
        self.assertEqual(scan.confidence, "fresh")
        midnight_side = next(orbit for orbit in self.orbits if orbit.number == 46754)
        self.assertEqual(local_scan(midnight_side, *SITE).day_night, "night")

    def test_stale_missing_and_retired(self):
        start = self.element.epoch + timedelta(days=6)
        end = start + timedelta(days=2)
        result = [local_scan(orbit, *SITE) for orbit in orbits([self.element], start, end)]
        scans = [scan for scan in result if scan and start <= scan.time < end]
        self.assertTrue(scans)
        self.assertTrue(all(scan.confidence == "stale" for scan in scans))
        self.assertFalse(list(orbits([self.element], end, end + timedelta(days=1))))
        intervals = availability(self.element.satellite, [self.element], start, end)
        self.assertEqual([row["confidence"] for row in intervals], ["stale", "missing"])
        self.assertEqual(availability(BY_NAME["Suomi NPP"], [], DAY, end)[0]["confidence"], "retired")

    def test_epochs_on_either_side_of_a_node_number_orbits_the_same(self):
        # Providers place many epochs exactly on the ascending node. Rounding
        # then puts the node just before or just after the epoch.
        first, second = self.orbits[3], self.orbits[9]

        def at_node(orbit, milliseconds):
            """Elements whose own node falls this long after their epoch."""
            epoch, anomaly = orbit.node, -GP["ARG_OF_PERICENTER"]
            days = (epoch - self.element.epoch) / timedelta(days=1)
            for _ in range(5):
                element = parse_element({**GP, "EPOCH": epoch.isoformat(), "REV_AT_EPOCH": orbit.number,
                                         "MEAN_ANOMALY": anomaly % 360,
                                         "RA_OF_ASC_NODE": GP["RA_OF_ASC_NODE"] + 0.9856 * days})
                node = ascending_node(element, epoch, timedelta(days=1 / GP["MEAN_MOTION"]))
                error = (node - epoch).total_seconds() - milliseconds / 1000
                anomaly += error * 360 * GP["MEAN_MOTION"] / 86400
            return element

        for before, after in ((-20, 20), (20, -20), (-20, -20)):
            with self.subTest(before=before, after=after):
                found = list(orbits([at_node(first, before), at_node(second, after)], DAY, DAY + timedelta(days=1)))
                gaps = [(b.node - a.node).total_seconds() / 60 for a, b in zip(found, found[1:])]
                self.assertTrue(all(95 < gap < 110 for gap in gaps), gaps)
                nodes = {o.number: o.node for o in found}
                self.assertLess(abs(nodes[first.number] - first.node), timedelta(seconds=30))

    def test_midnight_keeps_one_inventory_key(self):
        # Translate the public elements in time and rotate the orbital plane.
        # The resulting synthetic descending pass spans UTC midnight over India.
        epoch = self.element.epoch + timedelta(hours=3, minutes=30)
        element = parse_element({**GP, "EPOCH": epoch.isoformat(), "RA_OF_ASC_NODE": 321.63})
        split = DAY + timedelta(days=1)
        before = {o.id: regional_pass(o) for o in orbits([element], split - timedelta(minutes=30), split)}
        after = {o.id: regional_pass(o) for o in orbits([element], split, split + timedelta(minutes=30))}
        crossing = [p for p in before.values() if p and p.start < split < p.end]
        self.assertEqual(len(crossing), 1)
        self.assertEqual(after[crossing[0].orbit.id], crossing[0])

    def test_swath_edge_and_pixel_growth(self):
        morning = next(orbit for orbit in self.orbits if orbit.number == 46747)
        foot = ground_point(self.element, utc("2026-11-26T08:00:45"))
        inside = local_scan(morning, *offset_point(foot, 1519))
        outside = local_scan(morning, *offset_point(foot, 1521))
        self.assertIsNone(outside)
        self.assertGreater(inside.scan_angle_deg, 50)
        self.assertGreater(inside.scan_m, 650)
        self.assertGreater(inside.track_m, 700)
        center = local_scan(morning, math.degrees(foot.lon), math.degrees(foot.lat))
        self.assertAlmostEqual(center.scan_m, 375, places=2)

    def test_regional_bounds_include_a_point_on_india_envelope(self):
        point = (INDIA_BOUNDS[0], 20)
        hits = [(regional_pass(orbit), scan) for orbit in self.orbits if (scan := local_scan(orbit, *point))]
        self.assertTrue(hits)
        for regional, scan in hits:
            west, south, east, north = regional.bounds
            self.assertEqual(west, point[0])
            self.assertLessEqual(south, point[1])
            self.assertGreaterEqual(north, point[1])
            self.assertGreaterEqual(east, point[0])
            self.assertLessEqual(regional.start, scan.time)
            self.assertLessEqual(scan.time, regional.end)


@unittest.skipUnless(os.environ.get("FIMRA_PASS_INVENTORY_TEST") == "1", "requires a migrated test database")
class InventoryTest(unittest.TestCase):
    def setUp(self):
        self.db = psycopg.connect(os.environ.get("FIMRA_DATABASE_URL", ""), autocommit=True)
        self.addCleanup(self.db.close)
        transaction = self.db.transaction(force_rollback=True)
        transaction.__enter__()
        self.addCleanup(transaction.__exit__, None, None, None)
        self.element = parse_element(GP)
        self.sat = self.element.satellite
        self.end = DAY + timedelta(days=1)

    def test_import_and_inventory_are_idempotent(self):
        self.assertEqual(save_elements(self.db, [self.element], "celestrak-archive"), 1)
        self.assertEqual(save_elements(self.db, [self.element], "celestrak-archive"), 0)
        with inventory_lock(self.db) as locked:
            self.assertTrue(locked)
            first = refresh_inventory(self.db, DAY, self.end, [self.sat])
            second = refresh_inventory(self.db, DAY, self.end, [self.sat])
        self.assertGreater(first["passes"], 0)
        self.assertEqual(first["changed"], first["passes"])
        self.assertEqual(second["changed"], 0)
        self.assertEqual(second["passes"], first["passes"])
        sat, matches_box, matches_pass = self.db.execute("""
            SELECT satellite, ST_Covers(bounds, ST_SetSRID(ST_MakePoint(%s, %s), 4326)),
                   tstzrange(pass_start, pass_end, '[)') @> %s::timestamptz
            FROM fire_passes WHERE id = %s AND in_region
        """, (*SITE, SYNTHETIC_GRANULE[0], self.sat.pass_id(46747))).fetchone()
        self.assertEqual(sat, self.sat.name)
        self.assertTrue(matches_box)
        self.assertTrue(matches_pass)

        # Another set at the same epoch moves the track but retains its key.
        revision = parse_element({**GP, "ELEMENT_SET_NO": 1000, "RA_OF_ASC_NODE": 269.01})
        save_elements(self.db, [revision], "celestrak-archive")
        result = refresh_inventory(self.db, DAY, self.end, [self.sat])
        self.assertEqual(result["passes"], first["passes"])
        current_digest = self.db.execute("SELECT element_digest FROM fire_passes WHERE id = %s",
                                         (self.sat.pass_id(46747),)).fetchone()[0]
        self.assertEqual(current_digest, revision.digest)

        cell = h3.latlng_to_cell(SITE[1], SITE[0], 8)
        lat, lon = h3.cell_to_latlng(cell)
        result = predict(self.db, [self.sat], DAY, self.end, lon, lat)
        self.assertIn(self.sat.pass_id(46747), [scan["pass_id"] for scan in result["satellites"][0]["passes"]])

    def test_polling_cache_and_service_cooldown(self):
        attempts = []

        def fetch(norad_id):
            attempts.append(norad_id)
            if norad_id == self.sat.norad_id:
                raise HTTPError("", 503, "busy", {"Retry-After": "10800"}, None)
            return [parse_element({**GP, "NORAD_CAT_ID": norad_id})]

        now = self.db.execute("SELECT clock_timestamp()").fetchone()[0]
        with inventory_lock(self.db):
            self.assertEqual(poll_elements(self.db, now, fetch, pause=lambda _: None), 2)
            self.assertEqual(poll_elements(self.db, now + timedelta(hours=2, minutes=5), fetch,
                                           pause=lambda _: None), 0)
        self.assertEqual(attempts, [27424, 41335, 43013])
        count, cooldown = self.db.execute("SELECT count(*), min(next_attempt_at) FROM fire_orbit_gp_cache").fetchone()
        self.assertEqual(count, 5)
        self.assertEqual(cooldown, now + timedelta(hours=3))

    def test_validation_reports_matches_residuals_and_missing_catalogs(self):
        save_elements(self.db, [self.element], "celestrak-archive")
        self.db.execute("SELECT ensure_detection_partition(%s)", (DAY.date(),))
        for source, name, begin, end, key, site in (
            ("noaa_nodd", "N20", *SYNTHETIC_GRANULE, "orbit-nodd", SITE),
            ("firms", "1", utc("2026-11-26T08:00"), None, "orbit-firms", SITE),
            ("firms", "1", utc("2026-11-26T08:00"), None, "orbit-outside", OUTSIDE_SITE),
            ("firms", "2", utc("2026-11-26T08:00"), None, "orbit-missing", SITE),
        ):
            self.db.execute("""
                INSERT INTO detections (source, product, satellite, observed_at, geom, source_key, raw)
                VALUES (%s, 'VIIRS_SYNTHETIC', %s, %s, ST_SetSRID(ST_MakePoint(%s, %s), 4326), %s, %s::jsonb)
            """, (source, name, begin, *site, key,
                  json.dumps({"granule_start": str(begin), "granule_end": str(end)})))
        rows = validate(self.db, SYNTHETIC_GRANULE[0] - timedelta(minutes=1), SYNTHETIC_GRANULE[1], 20)
        self.assertEqual([row["match_rate"] for row in rows], [0.5, 0, 1])
        self.assertEqual(rows[1]["missing_elements"], 1)
        self.assertEqual(rows[2]["matched_fresh"], 1)
        offsets = rows[2]["offset_from_observed_start_seconds"]
        self.assertGreater(offsets["median"], 0)
        self.assertEqual(offsets["median_absolute_interval_residual"], 0)


@unittest.skipUnless(os.environ.get("FIMRA_PASS_INVENTORY_TEST") == "1", "requires a migrated test database")
class DeliveryTest(unittest.TestCase):
    def setUp(self):
        self.db = psycopg.connect(os.environ.get("FIMRA_DATABASE_URL", ""), autocommit=True)
        self.addCleanup(self.db.close)
        transaction = self.db.transaction(force_rollback=True)
        transaction.__enter__()
        self.addCleanup(transaction.__exit__, None, None, None)
        self.element = parse_element(GP)
        self.sat = self.element.satellite
        self.orbit = next(o for o in orbits([self.element], DAY, DAY + timedelta(days=1)) if o.number == 46747)
        self.start, self.end = utc("2026-11-26T07:55"), utc("2026-11-26T08:05")
        self.as_of = self.end + timedelta(hours=8)
        save_elements(self.db, [self.element], "celestrak-archive")
        refresh_inventory(self.db, self.start, self.end, [self.sat])
        self.db.execute("SELECT ensure_detection_partition(%s)", (DAY.date(),))

    def location(self, area=Point(*SITE), as_of=None):
        return expected_passes(self.db, area, self.start, self.end, as_of or self.as_of)

    def test_point_inventory_batch_matches_individual_windows(self):
        site = Point(*SITE)
        windows = {
            "site": (self.start, self.end, site),
            "outside": (self.start, self.end, Point(*OUTSIDE_SITE)),
            "later": (self.start + timedelta(days=2), self.end + timedelta(days=2), site),
        }
        satellites = ("NOAA-20", "NOAA-21", "Suomi NPP")
        batched = point_inventory(self.db, windows, satellites)
        self.assertTrue(batched["site"])
        for key, (start, end, point) in windows.items():
            self.assertEqual(batched[key], inventory_rows(self.db, start, end, satellites, point))
        self.assertEqual(expected_passes_batch(self.db, windows, self.as_of, inventory=batched), {
            key: expected_passes(self.db, point, start, end, self.as_of, inventory=batched[key])
            for key, (start, end, point) in windows.items()
        })

    def granule(self, key, area, has_fire=False, received=None, source="noaa_nodd", product="VIIRS_NOAA20_EFIRE",
                window=SYNTHETIC_GRANULE):
        self.db.execute("""
            INSERT INTO fire_granule_receipts
                (source, product, object_key, sensing_start, sensing_end, footprint, has_fire, received_at)
            VALUES (%s, %s, %s, %s, %s, ST_GeomFromWKB(%s, 4326), %s, %s)
        """, (source, product, key, *window, area.wkb, has_fire, received or self.end))

    def pixel(self, source, product, sat, when, key, site=SITE, raw=None):
        return self.db.execute("""
            INSERT INTO detections (source, product, satellite, observed_at, geom, source_key, raw, ingested_at)
            VALUES (%s, %s, %s, %s, ST_SetSRID(ST_MakePoint(%s, %s), 4326), %s, %s::jsonb, %s)
            RETURNING id
        """, (source, product, sat, when, *site, key, json.dumps(raw or {}), self.end)).fetchone()[0]

    def firms_run(self, product, at, *, status="succeeded", coverage=INDIA_BOUNDS):
        kind = "backfill" if product.endswith("_SP") else "poll"
        result = self.db.execute("""
            INSERT INTO ingest_runs (source, product, kind, installation_poll, window_start, window_end,
                status, started_at, finished_at, fetched_at, coverage_key, error_message)
            VALUES ('firms', %s, %s, %s, %s, %s, %s, %s, %s, %s,
                sha256(ST_AsEWKB(ST_Normalize(ST_MakeEnvelope(%s, %s, %s, %s, 4326)))), %s)
            RETURNING id
        """, (product, kind, kind == "poll", self.start - timedelta(hours=1), self.end + timedelta(hours=1),
              status, at, at, at, *coverage, "synthetic failure" if status == "failed" else None))
        return result.fetchone()[0]

    def check_receipt_batch(self, windows, as_of, *, local=True):
        batch = pass_receipts_batch(self.db, windows, as_of, local=local)
        self.assertEqual(batch, [pass_receipts(self.db, w.satellite, w.start, w.end, w.area, as_of, local=local)
                                 for w in windows])
        return batch

    def test_batch_matches_half_open_margins_and_satellite_aliases(self):
        left, right = self.start - MATCH_MARGIN, self.end + MATCH_MARGIN
        minute, tick = timedelta(minutes=1), timedelta(microseconds=1)
        area = Point(*SITE).wkb
        windows = [ReceiptWindow("NOAA-20", self.start, self.end, area),
                   ReceiptWindow("NOAA-21", self.start, self.end, area),
                   ReceiptWindow("NOAA-20", right + minute, right + 2 * minute, area)]
        self.pixel("firms", "VIIRS_NOAA20_NRT", " 1 ", left - minute, "ends-on-left")
        self.pixel("firms", "VIIRS_NOAA20_NRT", " 1 ", right, "on-right")
        self.pixel("firms", "VIIRS_NOAA20_SP", "N21", left, "wrong-satellite")
        self.granule("ends-on-left", Polygon(SYNTHETIC_FOOTPRINT), window=(left - minute, left))
        self.granule("starts-on-right", Polygon(SYNTHETIC_FOOTPRINT), window=(right, right + minute))
        first, second, third = self.check_receipt_batch(windows, self.as_of)
        self.assertTrue(all(d.evidence is None for d in (*first, *second)))
        self.assertEqual(third[0].evidence.key, "on-right")
        self.assertEqual(third[2].evidence.key, "starts-on-right")

        self.pixel("firms", "VIIRS_NOAA20_NRT", " 1 ", left - minute + tick, "overlaps-left")
        self.pixel("firms", "VIIRS_NOAA20_SP", "N20", right - tick, "inside-right")
        sensing_start = left - 3 * minute + tick
        self.pixel("noaa_nodd", "VIIRS_NOAA20_EFIRE", "N20", sensing_start, "lookback",
                   raw={"granule_start": sensing_start.isoformat(), "granule_end": (left + tick).isoformat()})
        first, _, _ = self.check_receipt_batch(windows, self.as_of)
        self.assertEqual([d.evidence.key for d in first], ["overlaps-left", "inside-right", "lookback"])
        future, = self.check_receipt_batch(windows[:1], left - tick)
        self.assertTrue(all(d.state == "pending" for d in future))

    def test_batch_matches_granule_time_footprints_and_receipt_order(self):
        area = Point(*SITE)
        window = ReceiptWindow("NOAA-20", self.start, self.end, area.wkb)
        footprint = Polygon(SYNTHETIC_FOOTPRINT)
        minute = timedelta(minutes=1)
        self.granule("early-empty", footprint, received=self.end - minute)
        self.granule("a-fire", footprint, has_fire=True)
        self.granule("b-fire", footprint, has_fire=True)
        self.granule("too-late", footprint, has_fire=True, received=self.as_of + minute)

        when = SYNTHETIC_GRANULE[0]
        self.pixel("noaa_nodd", "VIIRS_NOAA20_EFIRE", "N20", when, "missing-granule-time")
        local, = self.check_receipt_batch([window], self.as_of)
        regional, = self.check_receipt_batch([window], self.as_of, local=False)
        self.assertEqual(local[2].evidence.key, "early-empty")
        self.assertFalse(local[2].evidence.has_fire)
        self.assertEqual(regional[2].evidence.key, "a-fire")
        self.assertTrue(regional[2].evidence.has_fire)

        key = "EFIRE-VIIRSI_v1r3_n20_s202611260800050_e202611260801250_c202611260839210.nc"
        detection = self.pixel("noaa_nodd", "VIIRS_NOAA20_EFIRE", "N20", when, "has-object-time",
                               site=OUTSIDE_SITE, raw={"object_key": key})
        self.db.execute("""
            UPDATE detection_enrichment SET generated_footprint = ST_Multi(ST_GeomFromWKB(%s, 4326)),
                   footprint_method = 'fixture', footprint_version = 'fixture'
            WHERE (detection_id, observed_at) = (%s, %s)
        """, (footprint.wkb, detection, when))
        local, = self.check_receipt_batch([window], self.as_of)
        regional, = self.check_receipt_batch([window], self.as_of, local=False)
        self.assertEqual((local[2].evidence.kind, local[2].evidence.key), ("detection", key))
        self.assertEqual(local[2].first_received_at, self.end - minute)
        self.assertEqual(regional[2].evidence.key, "a-fire")

        # A populated footprint takes precedence even if the point is inside
        # the window. A detection without an enrichment row uses its point.
        at_site = self.pixel("firms", "VIIRS_NOAA20_SP", "N20", when, "point-at-site")
        self.db.execute("""
            UPDATE detection_enrichment
            SET generated_footprint = ST_Multi(ST_Translate(ST_GeomFromWKB(%s, 4326), 1, 0)),
                footprint_method = 'fixture', footprint_version = 'fixture'
            WHERE (detection_id, observed_at) = (%s, %s)
        """, (footprint.wkb, at_site, when))
        local, = self.check_receipt_batch([window], self.as_of)
        regional, = self.check_receipt_batch([window], self.as_of, local=False)
        self.assertIsNone(local[1].evidence)
        self.assertEqual(regional[1].evidence.key, "point-at-site")
        self.db.execute("DELETE FROM detection_enrichment WHERE (detection_id, observed_at) = (%s, %s)",
                        (at_site, when))
        local, = self.check_receipt_batch([window], self.as_of)
        self.assertEqual(local[1].evidence.key, "point-at-site")

    def test_batch_matches_firms_standard_and_nrt_eligibility(self):
        window = ReceiptWindow("NOAA-20", self.start, self.end, Point(*SITE).wkb)
        nrt_due = self.end + GRACE["firms_nrt"]
        tick = timedelta(microseconds=1)
        self.firms_run("VIIRS_NOAA20_NRT", nrt_due - tick)
        self.firms_run("VIIRS_NOAA20_NRT", nrt_due, status="failed")
        self.firms_run("VIIRS_NOAA20_NRT", nrt_due, coverage=(80, 20, 83, 22))
        nrt_id = self.firms_run("VIIRS_NOAA20_NRT", nrt_due)
        self.firms_run("VIIRS_NOAA20_NRT", nrt_due)
        self.firms_run("VIIRS_NOAA20_SP", self.end - tick)
        standard_id = self.firms_run("VIIRS_NOAA20_SP", self.end)
        early, = self.check_receipt_batch([window], self.end)
        self.assertIsNone(early[0].evidence)
        self.assertEqual(early[1].evidence.key, str(standard_id))
        due, = self.check_receipt_batch([window], nrt_due)
        self.assertEqual(due[0].evidence.key, str(nrt_id))

    def test_cloud_unknown_for_empty_granules_and_scope_of_receipt(self):
        # The assumed sky differs in these fixtures. Neither sparse result includes a cloud mask.
        for label, point in (("clear", SITE), ("cloudy", (81.45, 20.46))):
            x, y = point
            self.granule(label, box(x - 0.01, y - 0.01, x + 0.01, y + 0.01))
            result, = self.location(Point(*point))
            self.assertEqual((result.status, result.cloud), ("observed_with_no_fire_detected", "unknown"))
        self.assertEqual(coverage_wording(self.location(), self.as_of)[0].text,
                         "Not seen in 1 expected pass · cloud unknown")
        outside_both, = self.location(Point(81.6, 20.46))
        self.assertEqual((outside_both.status, outside_both.cloud), ("data_not_received", "unknown"))
        self.assertEqual(coverage_wording([outside_both], self.as_of)[0].text, "No data received for 1 pass")

    def test_shared_pass_counts_once_and_late_arrival_corrects_missing(self):
        self.assertEqual(self.location()[0].status, "data_not_received")
        late = self.as_of + timedelta(hours=1)
        self.granule("late-empty", Polygon(SYNTHETIC_FOOTPRINT), received=late)
        self.assertEqual(self.location()[0].status, "data_not_received")
        self.assertEqual(self.location(as_of=late)[0].status, "observed_with_no_fire_detected")
        self.pixel("firms", "VIIRS_NOAA20_NRT", "1", utc("2026-11-26T08:00"), "firms-fire")
        result, = self.location(as_of=late)
        self.assertEqual(result.pass_id, self.orbit.id)
        self.assertEqual((result.status, result.cloud), ("observed_with_fire", "unknown"))
        delivered = [(d.product.feed, d.state) for d in result.deliveries]
        self.assertEqual(delivered, [("firms_nrt", "received_with_fire"), ("firms_sp", "pending"),
                                     ("noaa_nodd", "received_no_fire")])
        self.assertEqual(coverage_wording([result], late), [])

    def test_due_boundary_and_idempotent_reconciliation(self):
        result, = self.location()
        due = result.ends_at + GRACE["firms_nrt"]
        early, = self.location(as_of=due - timedelta(microseconds=1))
        on_time, = self.location(as_of=due)
        self.assertEqual((early.status, on_time.status), ("not_yet_due", "data_not_received"))
        self.assertEqual(coverage_wording([early], due - timedelta(microseconds=1)), [])
        first = refresh_deliveries(self.db, self.start, self.end, self.as_of)
        second = refresh_deliveries(self.db, self.start, self.end, self.as_of)
        self.assertEqual(first, {"delivery_rows": 3, "deliveries_changed": 3})
        self.assertEqual(second, {"delivery_rows": 3, "deliveries_changed": 0})
        self.assertEqual(self.db.execute("""
            SELECT product, state FROM fire_pass_deliveries ORDER BY product
        """).fetchall(), [("VIIRS_NOAA20_EFIRE", "missed"), ("VIIRS_NOAA20_NRT", "missed"),
                         ("VIIRS_NOAA20_SP", "pending")])

    def test_firms_uses_successful_installation_window_after_grace_and_archive_window(self):
        self.firms_run("VIIRS_NOAA20_NRT", self.end)
        self.firms_run("VIIRS_NOAA20_NRT", self.as_of, status="failed")
        self.firms_run("VIIRS_NOAA20_NRT", self.as_of, coverage=(80, 20, 83, 22))
        self.assertEqual(self.location()[0].status, "data_not_received")
        run_id = self.firms_run("VIIRS_NOAA20_NRT", self.as_of)
        self.firms_run("VIIRS_NOAA20_SP", self.as_of)
        result, = self.location()
        self.assertEqual(result.status, "observed_with_no_fire_detected")
        nrt, sp, nodd = result.deliveries
        self.assertEqual((nrt.evidence.kind, nrt.evidence.key), ("ingest_run", str(run_id)))
        self.assertEqual((sp.state, nodd.state), ("received_no_fire", "missed"))

    def test_historic_nodd_object_key_and_report(self):
        key = "EFIRE-VIIRSI_v1r3_n20_s202611260800050_e202611260801250_c202611260839210.nc"
        self.pixel("noaa_nodd", "VIIRS_NOAA20_EFIRE", "N20", SYNTHETIC_GRANULE[0], "old-pixel",
                   raw={"object_key": key})
        self.assertEqual(self.location()[0].status, "observed_with_fire")
        report = {row["feed"]: row for row in delivery_report(self.db, self.start, self.end, self.as_of)}
        self.assertEqual(report["noaa_nodd"]["received_share"], 1)
        self.assertEqual(report["noaa_nodd"]["within_grace"], 1)
        self.assertEqual(report["noaa_nodd"]["arrival_delay_seconds"]["p95"], 0)
        self.assertEqual(report["firms_nrt"]["missed"], 1)

    def test_cdse_uses_sensing_window_and_late_receipt(self):
        element = parse_element({**GP, "NORAD_CAT_ID": 41335})
        save_elements(self.db, [element], "celestrak-archive")
        refresh_inventory(self.db, self.start, self.end, [element.satellite])
        ground = ground_point(element, utc("2026-11-26T08:00:45"))
        point = Point(math.degrees(ground.lon), math.degrees(ground.lat))
        start = self.location(point)
        slstr, = (p for p in start if p.instrument == "SLSTR")
        self.assertEqual(slstr.status, "data_not_received")
        self.granule("cdse-empty", point.buffer(0.02), received=self.as_of, source="cdse", product="SLSTR_S3A_FRP")
        slstr, = (p for p in self.location(point) if p.instrument == "SLSTR")
        self.assertEqual((slstr.status, slstr.cloud), ("observed_with_no_fire_detected", "unknown"))
        report = {row["feed"]: row for row in delivery_report(self.db, self.start, self.end, self.as_of)}
        self.assertEqual(report["cdse"]["after_grace"], 1)
        self.assertGreater(report["cdse"]["arrival_delay_seconds"]["p95"], GRACE["cdse"].total_seconds())

    def test_swath_edge_point_and_small_polygon(self):
        ground = ground_point(self.element, utc("2026-11-26T08:00:45"))
        inside = Point(*offset_point(ground, 1519))
        outside = Point(*offset_point(ground, 1521))
        self.assertEqual(self.location(inside)[0].pass_id, self.orbit.id)
        self.assertFalse(self.location(outside))
        # The polygon's centre is outside the swath, but a small part cuts its edge.
        polygon = outside.buffer(0.04)
        evidence = self.location(polygon)
        self.assertEqual(evidence[0].pass_id, self.orbit.id)
        windows = {"edge": (self.start, self.end, polygon)}
        inventory = point_inventory(self.db, windows, [self.sat.name])
        self.assertEqual(expected_passes_batch(self.db, windows, self.as_of, inventory=inventory), {"edge": evidence})
