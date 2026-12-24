"""Synthetic parity, delivery and restart checks on the shared worktree database."""

import os
import unittest
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import fire_links
from validate_pass_clusters import validate_day, validate_fixture
from fire_clusters import VERSION, backfill, process_day, save_clusters

MIDNIGHT = datetime(2023, 3, 1, tzinfo=UTC)
START = (MIDNIGHT - timedelta(days=1)).date()
END = (MIDNIGHT + timedelta(days=1)).date()
EARLY = MIDNIGHT + timedelta(hours=1)
LATE = MIDNIGHT + timedelta(hours=5)
ADMIN = "cluster-fixture"
SOURCES = frozenset(("firms", "noaa_nodd"))
PASS = "NOAA-20|VIIRS|orbit|2200"


class PassClusterGeometryTest(unittest.TestCase):
    def test_reference_parity_and_expected_members_at_spatial_edges(self):
        self.assertEqual(validate_fixture(), 5)


class PassClusterDatabaseTest(unittest.TestCase):
    def setUp(self):
        self.db = psycopg.connect(os.environ["FIMRA_DATABASE_URL"], row_factory=dict_row, autocommit=True)
        self.addCleanup(self.db.close)
        with self.db.transaction():
            self.db.execute("SELECT ensure_detection_partition('2023-02-01'), ensure_detection_partition('2023-03-01')")
            self.db.execute("""
                INSERT INTO fire_map_thresholds VALUES ('cluster-fixture', 'synthetic', 'synthetic', 50)
                ON CONFLICT DO NOTHING
            """)
            self.db.execute("""
                INSERT INTO fire_map_threshold_setting VALUES (true, 'cluster-fixture')
                ON CONFLICT (singleton) DO UPDATE SET version = excluded.version
            """)
            self.db.execute("INSERT INTO fire_map_admin_versions VALUES (%s, true) ON CONFLICT DO NOTHING", (ADMIN,))
            self.db.execute("DELETE FROM fire_cluster_days WHERE day >= %s AND day < %s", (START, END))
            self.db.execute("DELETE FROM fire_pass_clusters WHERE input_window && tstzrange(%s, %s, '[)')",
                            (START, END))
            self.db.execute("DELETE FROM fire_passes WHERE id = %s", (PASS,))
            self.db.execute("""
                DELETE FROM detections WHERE observed_at >= %s AND observed_at < %s AND source_key LIKE 'clusters-%%'
            """, (START, END))
            self.db.execute("""
                INSERT INTO fire_orbit_elements (norad_id, epoch, digest, omm, source)
                VALUES (43013, %s, repeat('a', 64), '{}', 'celestrak-archive') ON CONFLICT DO NOTHING
            """, (MIDNIGHT,))
            self.db.execute("""
                INSERT INTO fire_passes (id, norad_id, satellite, instrument, orbit_number, ascending_node,
                    pass_start, pass_end, bounds, element_epoch, element_digest, element_age_hours, confidence, model)
                VALUES (%s, 43013, 'NOAA-20', 'VIIRS', 2200, %s - interval '12 minutes',
                        %s - interval '5 minutes', %s + interval '5 minutes', ST_MakeEnvelope(77, 20, 79, 22, 4326),
                        %s, repeat('a', 64), 0, 'fresh', 'synthetic')
            """, (PASS, MIDNIGHT, MIDNIGHT, MIDNIGHT, MIDNIGHT))
            self.db.execute("""
                INSERT INTO fire_pass_deliveries (pass_id, source, product, due_at, state)
                VALUES (%s, 'firms', 'VIIRS_NOAA20_NRT', %s + interval '4 hours 5 minutes', 'pending'),
                       (%s, 'noaa_nodd', 'VIIRS_NOAA20_EFIRE', %s + interval '2 hours 5 minutes', 'pending'),
                       (%s, 'firms', 'VIIRS_NOAA20_SP', %s + interval '180 days', 'pending')
            """, (PASS, MIDNIGHT, PASS, MIDNIGHT, PASS, MIDNIGHT))

            self.root = self.pixel("firm", -30, 78.0, ready=False, frp=7)
            self.alias = self.pixel("nodd", 15, 78.0, source="noaa_nodd", product="VIIRS_NOAA20_EFIRE", frp=4)
            self.neighbor = self.pixel("neighbor", 40, 78.0004, frp=5, share=25)
            self.inferred = self.pixel("inferred", 60, 80.0, frp=None, share=None)
            self.db.execute("""
                INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at,
                    reason, distance_m, linked_at)
                VALUES (%s, %s, %s, %s, 'same_observation', 0, %s)
            """, (*self.alias, *self.root, MIDNIGHT + timedelta(minutes=15)))
            self.db.execute("""
                INSERT INTO fire_map_admin_assignments
                    (detection_id, observed_at, source_version, state_lgd_code, state_name,
                     district_lgd_code, district_name)
                VALUES (%s, %s, %s, 1, 'Fixture State', 2, 'Fixture District')
            """, (*self.root, ADMIN))

    def pixel(self, name, seconds, longitude, *, source="firms", product="VIIRS_NOAA20_NRT",
              ready=True, share=75, frp=5):
        row = self.db.execute("""
            INSERT INTO detections (source, source_key, product, satellite, instrument, observed_at, geom,
                                    ingested_at, scan_m, track_m, frp_mw, confidence, raw)
            VALUES (%s, %s, %s, 'N20', 'VIIRS', %s, ST_SetSRID(ST_MakePoint(%s, 21), 4326),
                    %s, 375, 375, %s, 'n', %s)
            RETURNING id, observed_at
        """, (source, "clusters-" + name, product, MIDNIGHT + timedelta(seconds=seconds), longitude, MIDNIGHT,
              frp, Jsonb({"granule_id": "fixture-granule"} if source == "noaa_nodd" else {}))).fetchone()
        key = row["id"], row["observed_at"]
        if ready:
            self.enrich(key, longitude, share)
        return key

    def enrich(self, key, longitude, share):
        self.db.execute("""
            UPDATE detection_enrichment SET generated_footprint = ST_Multi(ST_MakeEnvelope(%s, 20.9998, %s, 21.0002, 4326)),
                footprint_version = 'synthetic', footprint_method = 'synthetic', tree_cover_share = %s,
                reference_version = 'synthetic', share_method_version = 'synthetic',
                threshold_version = 'cluster-fixture', in_tree_cover = %s
            WHERE (detection_id, observed_at) = (%s, %s)
        """, (longitude - .0003, longitude + .0003, share, share >= 50 if share is not None else None, *key))

    def run_day(self, day=START, as_of=EARLY):
        return process_day(self.db, day, VERSION, ADMIN, SOURCES, as_of=as_of)

    def clusters(self):
        return {row["pass_key"]: row for row in self.db.execute("""
            SELECT *, xmin::text AS generation, ST_IsValid(footprint) AS valid, ST_NPoints(centroid) AS center_count
            FROM fire_pass_clusters WHERE input_window && tstzrange(%s, %s, '[)')
        """, (START, END))}

    def member(self, key):
        return self.db.execute("""
            SELECT detection_id, observed_at FROM fire_cluster_members
            WHERE (root_id, root_observed_at) = (%s, %s)
        """, key).fetchone()

    def test_midnight_halo_provider_swap_delivery_and_exact_parity(self):
        self.assertEqual(self.run_day(), 1)
        cluster = self.clusters()[PASS]
        self.assertEqual(cluster["pass_id"], PASS)
        self.assertEqual(cluster["viirs_count"], 2)
        self.assertEqual(cluster["frp_by_sensor"]["VIIRS"], {"count": 2, "sum_mw": 9, "min": 4, "max": 5, "mean": 4.5})
        self.assertEqual(cluster["tree_cover"], {"count": 2, "min": 25, "max": 75, "mean": 50, "at_or_above_threshold": 1})
        self.assertEqual(cluster["district_lgd_code"], 2)
        self.assertEqual(cluster["district_name"], "Fixture District")
        self.assertTrue(cluster["valid"])
        self.assertEqual(cluster["center_count"], 1)
        self.assertFalse(cluster["sealed"])
        self.assertEqual(tuple(self.member(self.root).values()), self.alias)
        self.assertIsNone(self.member(self.alias))
        self.assertEqual(validate_day(self.db, START, VERSION, ADMIN, SOURCES, as_of=EARLY), 1)
        self.assertIs(self.run_day(), False)
        self.assertEqual(self.clusters()[PASS]["generation"], cluster["generation"])

        self.enrich(self.root, 78, 75)
        self.run_day(MIDNIGHT.date())
        self.assertEqual(tuple(self.member(self.root).values()), self.root)
        swapped = self.clusters()[PASS]
        self.assertEqual(swapped["cluster_key"], cluster["cluster_key"])
        self.assertEqual(swapped["viirs_count"], 2)
        self.assertEqual(swapped["frp_by_sensor"]["VIIRS"]["sum_mw"], 12)
        inferred = next(row for row in self.clusters().values() if row["pass_method"] == "time")
        self.assertIsNone(inferred["pass_id"])
        self.assertFalse(inferred["sealed"])

        self.db.execute("""
            UPDATE fire_pass_deliveries SET state = 'received_with_fire', evidence_kind = 'granule',
                evidence_key = 'fixture', received_at = %s + interval '15 minutes'
            WHERE pass_id = %s AND right(product, 3) <> '_SP'
        """, (MIDNIGHT, PASS))
        self.run_day(MIDNIGHT.date())
        self.assertTrue(self.clusters()[PASS]["sealed"])
        self.assertEqual(validate_day(self.db, MIDNIGHT.date(), VERSION, ADMIN, SOURCES, as_of=EARLY), 2)

        self.run_day(MIDNIGHT.date(), LATE)
        self.assertTrue(all(row["sealed"] for row in self.clusters().values()))
        self.assertEqual(validate_day(self.db, MIDNIGHT.date(), VERSION, ADMIN, SOURCES, as_of=LATE), 2)

    def test_inventory_change_replaces_saved_inferred_pass_atomically(self):
        self.db.execute("UPDATE fire_passes SET confidence = 'stale' WHERE id = %s", (PASS,))
        self.run_day()
        self.assertIn("NOAA-20|VIIRS|granule|fixture-granule", self.clusters())
        self.db.execute("UPDATE fire_passes SET confidence = 'fresh' WHERE id = %s", (PASS,))
        self.run_day(MIDNIGHT.date())
        self.assertNotIn("NOAA-20|VIIRS|granule|fixture-granule", self.clusters())
        self.assertEqual(self.clusters()[PASS]["viirs_count"], 2)

    def test_crash_before_checkpoint_rolls_back_and_backfill_resumes(self):
        self.run_day(as_of=LATE)
        first = self.clusters()[PASS]

        def crash(db, ctx, work):
            save_clusters(db, ctx, work)
            raise RuntimeError("simulated failure before checkpoint")

        with patch("fire_clusters.save_clusters", side_effect=crash), self.assertRaises(RuntimeError):
            self.run_day(MIDNIGHT.date(), LATE)
        self.assertEqual(self.clusters()[PASS]["generation"], first["generation"])
        reached = self.db.execute("SELECT day FROM fire_cluster_days WHERE day >= %s AND day < %s ORDER BY day",
                                  (START, END)).fetchall()
        self.assertEqual(reached, [{"day": START}])
        with patch("fire_clusters.time.sleep"):
            backfill(self.db, START, END, VERSION, ADMIN, SOURCES, 2)
        self.assertEqual(validate_day(self.db, MIDNIGHT.date(), VERSION, ADMIN, SOURCES), 2)
        self.assertIs(self.run_day(MIDNIGHT.date(), LATE), False)

    def test_pending_streams_seal_at_their_grace_deadline(self):
        self.run_day()
        self.assertFalse(self.clusters()[PASS]["sealed"])
        self.run_day(as_of=LATE)
        self.assertTrue(self.clusters()[PASS]["sealed"])

    def refresh(self, day=MIDNIGHT.date()):
        """Replay a day as a new input token does."""
        self.db.execute("UPDATE fire_cluster_days SET input_token = repeat('0', 64) WHERE day = %s", (day,))
        return self.run_day(day, LATE)

    def test_refresh_rewrites_only_changed_passes(self):
        self.enrich(self.root, 78, 75)
        self.assertEqual(self.run_day(MIDNIGHT.date(), LATE), 2)
        before = self.clusters()
        self.assertEqual(self.refresh(), 2)
        self.assertEqual(self.clusters(), before)

        # The share changes a stored aggregate while the members stay the same.
        self.enrich(self.neighbor, 78.0004, 60)
        self.assertEqual(self.refresh(), 2)
        after = self.clusters()
        self.assertNotEqual(after[PASS]["generation"], before[PASS]["generation"])
        inferred = next(key for key, row in before.items() if row["pass_method"] == "time")
        self.assertEqual(after[inferred], before[inferred])
        self.assertEqual(validate_day(self.db, MIDNIGHT.date(), VERSION, ADMIN, SOURCES, as_of=LATE), 2)

        # A corrected member without a new aggregate also replaces the pass.
        self.db.execute("DELETE FROM fire_cluster_members WHERE (root_id, root_observed_at) = (%s, %s)", self.neighbor)
        self.refresh()
        self.assertIsNotNone(self.member(self.neighbor))

    def test_unchanged_refresh_queues_event_checks_without_new_links(self):
        parameters = fire_links.parameters_for(self.db, VERSION)

        def clean():
            for table in ("fire_provisional_cluster_links", "fire_provisional_groups", "fire_link_days",
                          "fire_link_input_days", "fire_event_dirty_groups"):
                self.db.execute(f"DELETE FROM {table} WHERE parameter_version = %s", (VERSION,))

        def link():
            return [fire_links.process_day(self.db, VERSION, day, parameters) for day in (START, MIDNIGHT.date())]

        def links():
            return {(row["cluster_key"], row["generation"]) for row in self.db.execute("""
                SELECT cluster_key, xmin::text AS generation FROM fire_provisional_cluster_links
                WHERE parameter_version = %s
            """, (VERSION,))}

        def queued():
            return {row["group_key"] for row in self.db.execute(
                "DELETE FROM fire_event_dirty_groups WHERE parameter_version = %s RETURNING group_key", (VERSION,))}

        clean()
        self.addCleanup(clean)
        self.enrich(self.root, 78, 75)
        self.run_day(MIDNIGHT.date(), LATE)
        link()
        link()
        first, groups = links(), queued()
        self.assertEqual(len(first), 2)
        self.assertTrue(groups)
        self.assertEqual(link(), [False, False])
        self.assertEqual(queued(), set())

        self.refresh()
        self.assertEqual(link(), [False, False])
        self.assertEqual(links(), first)
        self.assertEqual(queued(), groups)
        link()
        self.assertEqual(queued(), set())

        self.enrich(self.neighbor, 78.0004, 60)
        self.refresh()
        link()
        self.assertNotEqual(links(), first)
        self.assertEqual(queued(), groups)

        # The inferred pixel has little tree cover. Recorded forest makes it
        # count, and a recount gives the same result as linking it again.
        self.enrich(self.inferred, 80, 10)
        self.db.execute("INSERT INTO detection_recorded_forest VALUES (%s, %s, 'synthetic')", self.inferred)
        self.refresh()
        link()
        queued()
        counts = """
            SELECT l.cluster_key, l.tree_cover_count, (c.tree_cover->>'at_or_above_threshold')::integer AS saved,
                   g.tree_cover_count AS fire_count, g.public_eligible
            FROM fire_provisional_cluster_links l JOIN fire_pass_clusters c USING (parameter_version, cluster_key)
            JOIN fire_provisional_groups g USING (parameter_version, group_key)
            WHERE l.parameter_version = %s ORDER BY l.cluster_key
        """
        relinked, positions = self.db.execute(counts, (VERSION,)).fetchall(), links()
        self.assertEqual(sorted(row["saved"] for row in relinked), [1, 2])
        self.assertTrue(all(row["public_eligible"] for row in relinked))
        self.assertEqual(fire_links.recount_day(self.db, VERSION, MIDNIGHT.date(), parameters), 0)

        self.db.execute("DELETE FROM detection_recorded_forest WHERE (detection_id, observed_at) = (%s, %s)", self.inferred)
        self.assertEqual(fire_links.recount_day(self.db, VERSION, MIDNIGHT.date(), parameters), 1)
        lost = self.db.execute(counts, (VERSION,)).fetchall()
        self.assertEqual(sorted(row["saved"] for row in lost), [0, 2])
        self.assertEqual([row["public_eligible"] for row in lost].count(False), 1)
        self.assertEqual(len(queued()), 1)
        self.db.execute("INSERT INTO detection_recorded_forest VALUES (%s, %s, 'synthetic')", self.inferred)
        self.assertEqual(fire_links.recount_day(self.db, VERSION, MIDNIGHT.date(), parameters), 1)
        self.assertEqual(self.db.execute(counts, (VERSION,)).fetchall(), relinked)
        self.assertEqual(len(links()), len(positions))

        # A place that is hot all year does not count, even in tree cover. A
        # recount and a new link agree.
        self.db.execute("INSERT INTO detection_steady_heat VALUES (%s, %s, 'synthetic')", self.inferred)
        self.assertEqual(fire_links.recount_day(self.db, VERSION, MIDNIGHT.date(), parameters), 1)
        self.assertEqual(self.db.execute(counts, (VERSION,)).fetchall(), lost)
        self.enrich(self.inferred, 80, 90)
        self.refresh()
        link()
        self.assertEqual(self.db.execute(counts, (VERSION,)).fetchall(), lost)
        self.assertIs(fire_links.process_day(self.db, VERSION, MIDNIGHT.date(), parameters), False)
