"""Integration fixtures for the read-only calibration path on the shared stack."""

import os
import tempfile
import unittest
from contextlib import closing
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import psycopg
import pyarrow.parquet as pq

from feature_export import export_day, export_features
from parameters import config_for, read_json
from replay import database, load_manifest, replay

START = date(2024, 2, 29)
END = date(2024, 3, 4)
MIDNIGHT = datetime(2024, 3, 1, tzinfo=UTC)
WATERMARK = datetime(2024, 4, 1, tzinfo=UTC)
ORIGINAL_INGEST = WATERMARK - timedelta(days=1)


class CalibrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.url = os.environ["FIMRA_DATABASE_URL"]
        with psycopg.connect(cls.url) as db:
            db.execute("SELECT ensure_detection_partition('2024-02-01'), ensure_detection_partition('2024-03-01')")
            db.execute("""
                INSERT INTO fire_map_thresholds VALUES ('calibration-fixture', 'synthetic', 'synthetic', 50)
                ON CONFLICT DO NOTHING
            """)
            db.execute("""
                INSERT INTO fire_map_threshold_setting VALUES (true, 'calibration-fixture')
                ON CONFLICT (singleton) DO UPDATE SET version = excluded.version
            """)
            db.execute("""
                INSERT INTO fire_map_admin_versions VALUES ('calibration-fixture', true) ON CONFLICT DO NOTHING
            """)
            # The fixture namespace makes this target repeatable on an owned database.
            db.execute("DELETE FROM detections WHERE source_key LIKE 'event-fixture-%%' AND observed_at >= %s AND observed_at < %s",
                       (START, END))
            for n in range(3):
                cls.pixel(db, f"boundary-{n}", MIDNIGHT, 75 + n, 20)
            parent = cls.pixel(db, "parent", MIDNIGHT - timedelta(seconds=30), 75, 21, share=20)
            alias = cls.pixel(db, "alias", MIDNIGHT + timedelta(seconds=150), 75, 21, share=90, product="VIIRS_NOAA20_SP",
                              ingested=ORIGINAL_INGEST + timedelta(hours=1))
            db.execute("""
                INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason,
                                             distance_m, linked_at)
                VALUES (%s, %s, %s, %s, 'same_observation', 0, %s)
            """, (*alias, *parent, ORIGINAL_INGEST + timedelta(hours=1)))
            db.execute("""
                INSERT INTO fire_map_admin_assignments
                    (detection_id, observed_at, source_version, state_lgd_code, district_lgd_code)
                VALUES (%s, %s, 'calibration-fixture', 1, 2)
            """, parent)
            # Dense cores connected through one weak observation. The second
            # latitude has the same graph with a strong neck.
            for lat in (21.5, 22.5):
                for n, offset in enumerate([0, .0004, .0008, .0022, .0036, .004, .0044]):
                    cls.pixel(db, f"dense-{lat}-{n}", MIDNIGHT + timedelta(hours=1), 80 + offset, lat,
                              confidence="l" if n == 3 and lat == 21.5 else "n")
            cls.pixel(db, "coarse-ambiguous", MIDNIGHT + timedelta(hours=1, minutes=2), 80.0022, 21.5,
                      product="MODIS_SP", instrument="MODIS", satellite="Terra", half_size=.002)
            cls.pixel(db, "coarse-unique", MIDNIGHT + timedelta(minutes=10), 76, 20,
                      product="MODIS_SP", instrument="MODIS", satellite="Terra", half_size=.002)
            for hours in (0, 30):
                cls.pixel(db, f"repeat-{hours}", MIDNIGHT + timedelta(hours=hours), 82, 22)
            for n in range(10):
                cls.pixel(db, f"stationary-{n}", MIDNIGHT + timedelta(hours=3 * n), 83, 23)
            cls.pixel(db, "half-first", MIDNIGHT, 84, 24, share=50)
            cls.pixel(db, "half-second", MIDNIGHT, 84.0003, 24, share=None)
            cls.pixel(db, "outside", MIDNIGHT, 85, 25, share=49)
            # Explicit known fixed heat flags are exported even at high tree cover.
            db.execute("""
                INSERT INTO fixed_heat_sites
                SELECT (fixed_heat_cell(ST_SetSRID(ST_MakePoint(86, 26), 4326)))[1],
                       (fixed_heat_cell(ST_SetSRID(ST_MakePoint(86, 26), 4326)))[2],
                       ST_SetSRID(ST_MakePoint(86, 26), 4326), 'synthetic', 'synthetic', 'synthetic',
                       '{}'::jsonb, true, 'confirmed'
                ON CONFLICT DO NOTHING
            """)
            cls.pixel(db, "fixed", MIDNIGHT, 86, 26)

    @staticmethod
    def pixel(db, key, at, lon, lat, *, ingested=ORIGINAL_INGEST, instrument="VIIRS", product="VIIRS_NOAA20_NRT",
              satellite="N20", confidence="n", half_size=.0003, share=70):
        row = db.execute("""
            INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom,
                                    ingested_at, scan_m, track_m, frp_mw, confidence)
            VALUES ('firms', %s, %s, %s, %s, %s, ST_SetSRID(ST_MakePoint(%s, %s),4326), %s, 375, 375, 5, %s)
            RETURNING id, observed_at
        """, (product, f"event-fixture-{key}", satellite, instrument, at, lon, lat, ingested, confidence)).fetchone()
        db.execute("""
            UPDATE detection_enrichment
            SET generated_footprint = ST_Multi(ST_MakeEnvelope(%s, %s, %s, %s, 4326)),
                footprint_version = 'synthetic', footprint_method = 'synthetic', tree_cover_share = %s,
                reference_version = 'synthetic', share_method_version = 'synthetic',
                threshold_version = 'calibration-fixture', in_tree_cover = %s
            WHERE (detection_id, observed_at) = (%s, %s)
        """, (lon - half_size, lat - half_size, lon + half_size, lat + half_size, share,
              share >= 50 if share is not None else None, *row))
        return row

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def export(self, name, page=2, watermark=WATERMARK, url=None):
        target = self.root / name
        target.mkdir(exist_ok=True)
        export_features(url or self.url, target, START, END, "reference-v1", "calibration-fixture", page, watermark)
        return target, load_manifest(target)

    def test_registered_candidate_matches_replay_configuration(self):
        settings = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")
        with psycopg.connect(self.url) as db:
            parameters, = db.execute("SELECT parameters FROM fire_tracking_parameters WHERE version = %s",
                                     (settings["version"],)).fetchone()
        self.assertEqual(config_for(settings["version"], parameters), settings)

    def test_inventory_passes_snapshot_export(self):
        start = MIDNIGHT - timedelta(minutes=3)
        stop = MIDNIGHT + timedelta(minutes=3)
        epoch = start - timedelta(hours=1)
        element = "0" * 64
        pass_key = "NOAA-20|VIIRS|orbit|17"
        with psycopg.connect(self.url) as db:
            db.execute("""
                INSERT INTO fire_orbit_elements (norad_id, epoch, digest, omm, source)
                VALUES (43013, %s, %s, '{}', 'celestrak-archive')
            """, (epoch, element))
            db.execute("""
                INSERT INTO fire_passes (id, norad_id, satellite, instrument, orbit_number, ascending_node,
                                         pass_start, pass_end, bounds, element_epoch, element_digest,
                                         element_age_hours, confidence, model)
                VALUES (%s, 43013, 'NOAA-20', 'VIIRS', 17, %s, %s, %s,
                        ST_MakeEnvelope(74, 19, 76, 22, 4326), %s, %s, 1, 'fresh', 'synthetic')
            """, (pass_key, epoch, start, stop, epoch, element))
        try:
            path = self.root / "inventory-features"
            path.mkdir()
            manifest = export_features(self.url, path, START, END, "reference-v1", "calibration-fixture", 2,
                                       WATERMARK, inventory=True)
            rows = [row for file in path.glob("day=*/tile=*/*.parquet") for row in pq.ParquetFile(file).read().to_pylist()]
            matched = [row for row in rows if row["pass_method"] == "inventory"]
            self.assertEqual(len(matched), 3)
            self.assertTrue(all(row["pass_key"] == pass_key and row["pass_end_at"] == stop for row in matched))
            self.assertEqual(len(manifest["pass_inventory_sha256"]), 64)
            with self.assertRaisesRegex(ValueError, "different UTC export range"):
                export_features(self.url, path, START, END + timedelta(days=1), "reference-v1",
                                "calibration-fixture", 2, WATERMARK, inventory=True)
            with psycopg.connect(self.url) as db:
                db.execute("DELETE FROM fire_passes WHERE id = %s", (pass_key,))
            self.assertEqual(manifest, export_features(self.url, path, START, END, "reference-v1", "calibration-fixture", 2,
                                                      WATERMARK, inventory=True))
        finally:
            with psycopg.connect(self.url) as db:
                db.execute("DELETE FROM fire_passes WHERE id = %s", (pass_key,))
                db.execute("DELETE FROM fire_orbit_elements WHERE norad_id=43013 AND epoch=%s AND digest=%s", (epoch, element))

    def test_keyset_boundaries_aliases_and_stable_hashes(self):
        path, first = self.export("first")
        non_utc_url = psycopg.conninfo.make_conninfo(self.url, options="-c timezone=Asia/Kolkata")
        _, second = self.export("second", page=9, url=non_utc_url)
        self.assertEqual(first["content_sha256"], second["content_sha256"])
        self.assertEqual([1, 32, 3, 0], [day["rows"] for day in first["days"]])
        rows = [row for path in path.glob("day=*/tile=*/*.parquet") for row in pq.ParquetFile(path).read().to_pylist()]
        self.assertEqual(len(rows), len({row["key"] for row in rows}))
        representative = next(row for row in rows if row["product"] == "VIIRS_NOAA20_SP")
        self.assertEqual(MIDNIGHT - timedelta(seconds=30), representative["anchor_at"])
        self.assertEqual(MIDNIGHT + timedelta(seconds=150), representative["observed_at"])
        self.assertNotEqual(representative["key"], representative["representative_key"])
        self.assertEqual((90, 1, 2), (representative["tree_cover_share"], representative["state_lgd_code"],
                                      representative["district_lgd_code"]))
        self.assertTrue(next(row for row in rows if row["longitude"] == 86)["fixed_heat"])
        _, same_path = self.export("first")
        self.assertEqual(first, same_path)

    def test_late_input_watermark_and_resumed_days(self):
        _, original = self.export("original")
        def interrupt(db, stage, day, *args):
            if day > START:
                raise InterruptedError("Synthetic interruption")
            return export_day(db, stage, day, *args)
        with patch("feature_export.export_day", side_effect=interrupt):
            with self.assertRaises(InterruptedError):
                self.export("resumed")
        self.assertTrue((self.root / "resumed" / f"day={START}" / "day.json").exists())
        self.assertFalse((self.root / "resumed" / "manifest.json").exists())
        with psycopg.connect(self.url) as db:
            late = self.pixel(db, "late", MIDNIGHT + timedelta(days=1), 90, 30,
                              ingested=WATERMARK + timedelta(seconds=1))
        try:
            _, resumed = self.export("resumed")
            _, newer = self.export("newer", watermark=WATERMARK + timedelta(seconds=2))
            self.assertEqual(original["content_sha256"], resumed["content_sha256"])
            self.assertNotEqual(resumed["content_sha256"], newer["content_sha256"])
            self.assertEqual(resumed["days"][2]["rows"] + 1, newer["days"][2]["rows"])
        finally:
            with psycopg.connect(self.url) as db:
                db.execute("DELETE FROM detections WHERE (id, observed_at) = (%s, %s)", late)

    def test_replay_dense_bridge_near_repeat_and_stationary_heat(self):
        features, manifest = self.export("features")
        config = manifest["configuration"]["parameters"]
        candidate = config_for("longer-gap", dict(config["parameters"], maximum_gap_hours=36))
        selected = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")
        with closing(database(self.root / "scratch.sqlite")) as db:
            result, alternate, coarse = replay(features, manifest, db, [config, candidate, selected],
                                               False, 0, 12, 0, 24, 1000, 400)
        reference = result["metrics"]["utc_event"]
        self.assertEqual(reference["viirs_assignment_sha256"], coarse["metrics"]["utc_event"]["viirs_assignment_sha256"])
        self.assertGreater(result["pass_statistics"]["dense_graph_bridges"], 0)
        self.assertEqual(1, result["pass_statistics"]["low_confidence_bridges"])
        self.assertEqual(1, reference["fragmentation"]["near_repeat_new_events"])
        self.assertEqual(2, reference["event_counts_by_tier"]["persistent_stationary_heat"])
        self.assertGreater(reference["stationary_heat_event_share"], 0)
        self.assertEqual({"ambiguous": 1, "attached": 1, "unmatched": 0}, reference["coarse_matches"])
        sampled = reference["review_sample"]
        at_half = next(row for row in sampled if 84 <= row["longitude"] < 84.001)
        self.assertTrue(at_half["public_eligible"])
        outside = next(row for row in sampled if row.get("longitude") == 85)
        self.assertFalse(outside["public_eligible"])
        self.assertEqual(2, at_half["viirs"])
        self.assertEqual(0, alternate["metrics"]["utc_event"]["fragmentation"]["near_repeat_new_events"])
        self.assertEqual(1, alternate["metrics"]["utc_event"]["event_counts_by_tier"]["tracked"])

    def test_delivery_replay_determinism_and_id_churn(self):
        features, manifest = self.export("features")
        config = manifest["configuration"]["parameters"]
        results = []
        for run in range(2):
            with closing(database(self.root / f"scratch-{run}.sqlite")) as db:
                [result] = list(replay(features, manifest, db, [config], True, 3, 12, 2, 24, 1000, 400, sealed=True))
                results.append(result)
        self.assertEqual(*results)
        result = results[0]
        self.assertGreater(result["input"]["injected_replacements"], 0)
        self.assertEqual(1, result["input"]["earlier_provider_versions"])
        self.assertGreaterEqual(result["input"]["replacements_applied"], result["input"]["injected_replacements"])
        self.assertGreater(result["id_churn"]["renamed_viirs"], 0)
        self.assertEqual(result["metrics"]["utc_event"]["viirs_assigned"], result["id_churn"]["viirs"])
        self.assertEqual(result["metrics"]["delivery_event"]["viirs_assigned"], result["id_churn"]["viirs"])
        self.assertEqual(result["metrics"]["sealed_event"]["viirs_assigned"], result["sealed_churn"]["viirs"])
        with closing(database(self.root / "acquisition.sqlite")) as db:
            [stress] = list(replay(features, manifest, db, [config], True, 3, 12, 2, 24, 1000, 400,
                                   sealed=True, arrival_clock="acquisition"))
        self.assertEqual("acquisition", stress["delivery_scenario"]["arrival_clock"])
        self.assertEqual(result["metrics"]["utc_event"]["viirs_assignment_sha256"],
                         stress["metrics"]["utc_event"]["viirs_assignment_sha256"])
