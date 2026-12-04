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

from fire_pass_inventory import inventory_lock, poll_elements, refresh_inventory, save_elements
from fire_pass_validation import validate
from fire_passes import predict
from orbit_elements import BY_NAME, availability, parse_element, parse_gp, utc
from orbit_prediction import INDIA_BOUNDS, ground_point, local_scan, offset_point, orbits, regional_pass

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
