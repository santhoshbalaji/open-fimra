"""Linking parity and recovery checks on synthetic inputs."""

import hashlib
import os
import unittest
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from shapely import box, to_wkb

from validate_fire_links import fixture, stored_day
from fire_cluster_geometry import components
from fire_link_geometry import Cluster, Coarse, coarse_links, group_attributes, temporal_links
from fire_links import VERSION, archive_pending, process_day, save_groups
from parameters import read_json
from tracking_geometry import geographic_union
from replay import database

PARAMS = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")["parameters"]
HOUR = 3600
NOW = datetime(2023, 4, 5, 23, tzinfo=UTC)
DAY = timedelta(days=1)


def anchor(key, hour, x=0, *, pass_key=None, fixed=False, count=1, eligible=1, seconds=0):
    return Cluster(key, pass_key or key, hour * HOUR + seconds, box(x, 0, x + 100, 100), fixed, count, eligible)


def link(items):
    return {item.key: result for item, result in temporal_links(items, [], (), PARAMS)}


class LinkGeometryTest(unittest.TestCase):
    def test_reference_fixture(self):
        self.assertEqual(fixture()["clusters"], 5)

    def test_missed_pass_and_inclusive_maximum_gap(self):
        first = anchor("a", 0)
        boundary = anchor("b", 24, 3100)
        self.assertEqual(link([first, boundary])["b"].group, "a")
        for outside in [anchor("b", 24, 3100, seconds=0.000001), anchor("b", 24, 3100.000001)]:
            self.assertEqual(link([first, outside])["b"].group, "b")
        self.assertEqual(link([first, anchor("b", 12, 2500)])["b"].group, "a")
        self.assertEqual(link([first, anchor("b", 1, 1000)])["b"].group, "b")

    def test_chain_and_dense_bridge(self):
        chain = [anchor("a", 0), anchor("b", 12, 3000), anchor("c", 23, 6000)]
        self.assertEqual([row.group for row in link(chain).values()], ["a", "a", "a"])
        # One broad strong component can overlap two already separate groups.
        # It starts a third group and records both candidates.
        first = anchor("a", 0)
        second = anchor("b", 0, 1800)
        bridge = Cluster("bridge", "bridge", HOUR, box(50, 0, 1850, 100), False, 8, 4)
        result = link([first, second, bridge])
        self.assertEqual(result["bridge"].outcome, "ambiguous")
        self.assertEqual(result["bridge"].group, "bridge")
        self.assertEqual(result["bridge"].candidates, ("a", "b"))

    def test_low_confidence_bridge_cannot_extend_a_pass_cluster(self):
        def pixel(key, x, confidence):
            return dict(key=key, observed_at=NOW, confidence=confidence, fixed_heat=False,
                        footprint=to_wkb(geographic_union(box(x, 0, x + 80, 60))))

        left = pixel("left", 0, "h")
        right = pixel("right", 280, "n")
        weak = pixel("weak", 140, "l")
        unambiguous = pixel("near-left", -100, "l")
        groups = {frozenset(row["key"] for row in rows) for rows, _ in
                  components([weak, left, right, unambiguous], PARAMS)}
        self.assertEqual(groups, {frozenset(("left", "near-left")), frozenset(("right",))})

    def test_order_and_same_pass_competition(self):
        items = [anchor("a", 0), anchor("b", 1, pass_key="next"), anchor("c", 1, pass_key="next")]
        expected = link(items)
        self.assertEqual(expected, link(list(reversed(items))))
        self.assertEqual(expected, link([items[1], items[2], items[0]]))
        self.assertEqual(expected["b"].previous, "a")
        self.assertEqual(expected["c"].outcome, "same_pass_competition")
        self.assertEqual(expected["c"].group, "c")

    def test_coarse_unique_groups_and_windows(self):
        sources = [(anchor("a", 0), "west"), (anchor("b", 1), "west"), (anchor("c", 0, 350), "east")]
        pixels = [
            Coarse("large", "MODIS", 0, box(0, 0, 450, 100)),
            Coarse("unique", "SLSTR", 0, box(0, 0, 100, 100)),
            Coarse("boundary", "MODIS", -2 * HOUR, box(0, 0, 100, 100)),
            Coarse("shorter-window", "SEVIRI", -2 * HOUR, box(0, 0, 100, 100)),
            Coarse("missing", "MODIS", 0, None),
        ]
        actual = {item.key: result for item, result in coarse_links(pixels, sources, PARAMS)}
        self.assertEqual(actual, {
            "large": ("ambiguous", None, ("east", "west")),
            "unique": ("attached", "west", ("west",)),
            "boundary": ("attached", "west", ("west",)),
            "shorter-window": ("unmatched", None, ()),
            "missing": ("unmatched", None, ()),
        })

    def test_tiers_stationary_class_and_missing_tree_cover(self):
        for passes, count, eligible, fixed, extent, tier, public in (
            (1, 2, 1, False, 2500, "sighting", True),
            (2, 8, 3, False, 2500, "tracked", False),
            (3, 7, 4, False, 2500, "tracked", True),
            (3, 8, 4, False, 2500, "large", True),
            (9, 9, 0, False, 2500, "large", False),
            (10, 10, 5, False, 2500, "persistent_stationary_heat", True),
            (10, 10, 5, False, 2500.0001, "large", True),
            (1, 1, 0, True, 5000, "persistent_stationary_heat", False),
        ):
            with self.subTest(passes=passes, count=count, fixed=fixed, extent=extent):
                self.assertEqual(group_attributes(PARAMS, passes, count, eligible, fixed, (0, 0, extent, 0)),
                                 (extent, tier, public))
        # Four detections, two with no tree-cover value and one below the threshold.
        self.assertFalse(group_attributes(PARAMS, 1, 4, 1, False, (0, 0, 100, 0))[2])


class LinkDatabaseTest(unittest.TestCase):
    def setUp(self):
        self.db = psycopg.connect(os.environ["FIMRA_DATABASE_URL"], row_factory=dict_row, autocommit=True)
        self.addCleanup(self.db.close)
        self.start = NOW.date()
        self.end = self.start + 3 * DAY
        with self.db.transaction():
            self.db.execute("SELECT ensure_detection_partition('2023-04-01')")
            self.db.execute("""
                INSERT INTO fire_map_thresholds VALUES ('link-fixture', 'synthetic', 'synthetic', 50)
                ON CONFLICT DO NOTHING
            """)
            self.db.execute("""
                INSERT INTO fire_map_threshold_setting VALUES (true, 'link-fixture')
                ON CONFLICT (singleton) DO UPDATE SET version = excluded.version
            """)
            self.db.execute("""
                DELETE FROM fire_provisional_groups WHERE first_observed_at >= %s AND first_observed_at < %s
            """, (self.start, self.end))
            for table in ("fire_link_days", "fire_provisional_cluster_links", "fire_provisional_coarse_links"):
                self.db.execute(f"DELETE FROM {table} WHERE day >= %s AND day < %s", (self.start, self.end))
            self.db.execute("DELETE FROM fire_pass_clusters WHERE pass_key LIKE 'link-fixture-%%'")
            self.db.execute("DELETE FROM detections WHERE source_key LIKE 'link-fixture-%%'")

    def insert_cluster(self, name, instant, x=0, *, sealed=True):
        key = hashlib.sha256(name.encode()).hexdigest()
        self.db.execute("""
            INSERT INTO fire_pass_clusters
                (parameter_version, cluster_key, pass_key, pass_method, satellite, input_window, footprint, centroid,
                 viirs_count, footprint_methods, frp_by_sensor, tree_cover, fixed_heat, sealed,
                 link_observed_at, link_footprint)
            VALUES (%s, %s, %s, 'time', 'NOAA-20', tstzrange(%s, %s, '[]'),
                    ST_Multi(ST_MakeEnvelope(79.99, 21.99, 80.01, 22.01, 4326)),
                    ST_SetSRID(ST_MakePoint(80, 22), 4326), 2, ARRAY['synthetic'], '{}',
                    '{"count": 1, "at_or_above_threshold": 1}', false, %s, %s, %s)
        """, (VERSION, key, "link-fixture-" + name, instant, instant, sealed, instant, to_wkb(box(x, 0, x + 100, 100))))
        return key

    def insert_coarse(self, name, instant, instrument, *, ready=True):
        row = self.db.execute("""
            INSERT INTO detections (source, source_key, product, satellite, instrument, observed_at, geom,
                                    ingested_at, raw)
            VALUES ('firms', %s, %s, 'Aqua', %s, %s, ST_SetSRID(ST_MakePoint(80, 22), 4326), %s, '{}')
            RETURNING id, observed_at
        """, ("link-fixture-" + name, instrument + "_SP", instrument, instant, instant)).fetchone()
        if ready:
            self.db.execute("""
                UPDATE detection_enrichment SET generated_footprint =
                    ST_Multi(ST_MakeEnvelope(79.9999, 21.9999, 80.0005, 22.0005, 4326)),
                    footprint_version = 'synthetic', footprint_method = 'synthetic'
                WHERE (detection_id, observed_at) = (%s, %s)
            """, (row["id"], row["observed_at"]))

    def run_day(self, day, *, coarse=False):
        return process_day(self.db, VERSION, day, PARAMS, coarse=coarse)

    def assignments(self):
        return {row["cluster_key"]: row["group_key"] for row in self.db.execute("""
            SELECT cluster_key, group_key FROM fire_provisional_cluster_links
            WHERE day >= %s AND day < %s
        """, (self.start, self.end))}

    def test_checkpoint_crash_resume_and_late_correction_across_days(self):
        mid = self.start + DAY
        last = mid + DAY
        a = self.insert_cluster("earliest", NOW)
        self.insert_cluster("unsealed", NOW, sealed=False)
        b = self.insert_cluster("middle", NOW + DAY - timedelta(hours=1))
        c = self.insert_cluster("latest", NOW + 2 * DAY - timedelta(hours=2))
        self.insert_coarse("matched", NOW + DAY - timedelta(hours=1), "MODIS")
        self.insert_coarse("missing", NOW + DAY - timedelta(hours=1), "MODIS", ready=False)

        def crash(*args):
            save_groups(*args)
            raise RuntimeError("simulated exit before checkpoint")

        with patch("fire_links.save_groups", side_effect=crash):
            with self.assertRaisesRegex(RuntimeError, "before checkpoint"):
                self.run_day(self.start)
        self.assertEqual(self.assignments(), {})
        self.assertIsNone(self.db.execute("SELECT 1 FROM fire_provisional_groups WHERE group_key = %s", (a,)).fetchone())
        self.assertIsNone(self.db.execute("SELECT 1 FROM fire_link_days WHERE day = %s", (self.start,)).fetchone())

        for day in (self.start, mid, last):
            self.assertEqual(self.run_day(day), 1)
        self.assertEqual(self.run_day(mid, coarse=True), 2)
        self.assertIs(self.run_day(mid, coarse=True), False)
        self.assertIs(self.run_day(self.start), False)
        self.assertEqual(self.assignments(), {a: a, b: a, c: a})
        group = self.db.execute("SELECT * FROM fire_provisional_groups WHERE group_key = %s", (a,)).fetchone()
        self.assertEqual((group["tier"], group["public_eligible"]), ("tracked", True))
        with closing(database(":memory:")) as reference:
            self.assertEqual(self.run_day(self.start, coarse=True), 0)
            self.assertEqual(stored_day(self.db, reference, VERSION, self.start, PARAMS, False), (1, 0, 1))
            self.assertEqual(stored_day(self.db, reference, VERSION, mid, PARAMS, False), (1, 2, 1))

        # Retract the earliest pass after three days have already committed.
        self.db.execute("DELETE FROM fire_pass_clusters WHERE cluster_key = %s", (a,))
        self.assertEqual(archive_pending(self.db, VERSION, self.end, coarse=False), [self.start])
        self.assertEqual(self.run_day(self.start), 0)
        self.assertEqual(self.run_day(mid), 1)
        self.assertEqual(self.run_day(last), 1)
        self.assertEqual(self.assignments(), {b: b, c: b})
        self.assertIsNone(self.db.execute("SELECT 1 FROM fire_provisional_groups WHERE group_key = %s", (a,)).fetchone())
        with patch("fire_links.coarse_links", side_effect=RuntimeError("simulated coarse exit")):
            with self.assertRaisesRegex(RuntimeError, "coarse exit"):
                self.run_day(mid, coarse=True)
        self.assertEqual(self.db.execute("""
            SELECT group_key FROM fire_provisional_coarse_links WHERE day = %s AND outcome = 'attached'
        """, (mid,)).fetchone()["group_key"], a)
        self.assertEqual(self.run_day(mid, coarse=True), 2)
        self.assertEqual(self.db.execute("""
            SELECT group_key FROM fire_provisional_coarse_links WHERE day = %s AND outcome = 'attached'
        """, (mid,)).fetchone()["group_key"], b)
        with closing(database(":memory:")) as reference:
            self.assertEqual(stored_day(self.db, reference, VERSION, mid, PARAMS, False), (1, 2, 1))

    def test_existing_link_moves_across_midnight_once(self):
        next_day = self.start + DAY
        key = self.insert_cluster("moved", NOW)
        self.assertEqual(self.run_day(self.start), 1)
        self.db.execute("DELETE FROM fire_pass_clusters WHERE cluster_key = %s", (key,))
        self.insert_cluster("moved", NOW + timedelta(hours=2))
        self.assertEqual(self.run_day(next_day), 1)
        self.assertEqual(self.assignments(), {key: key})
        self.assertEqual(self.run_day(self.start), 0)
        self.assertEqual(self.run_day(next_day), 1)
        self.assertIs(self.run_day(next_day), False)
