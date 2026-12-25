"""Synthetic checks for Fire Map event identity, evidence and transactions."""

import os
import unittest
from collections import Counter
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from shapely import box

from fire_clusters import VERSION, geometry_hex
from fire_event_products import coverage_metrics, ordered_outlines, product_digest
from fire_event_state import event_status, identity_claims, passes_with_fire, sensor_metrics, subsequent_passes
from fire_events import backfill, drain_batch, enqueue_day, enqueue_products_day, load_evidence
from fire_link_geometry import group_attributes, pass_starts
from fire_links import parameters_for, process_coarse, recount_day, save_groups
from fire_pass_evidence import PassEvidence
from tracking_geometry import projected
from validate_fire_events import replay

ZERO = datetime(2023, 5, 2, tzinfo=UTC)
AS_OF = ZERO + timedelta(days=12)


class FireEventRulesTest(unittest.TestCase):
    def test_count_only_due_fresh_local_viirs_opportunities(self):
        def opportunity(key, hours, status, *, confidence="fresh", instrument="VIIRS"):
            starts = ZERO + timedelta(hours=hours)
            return PassEvidence(key, "NOAA-20", instrument, starts, starts + timedelta(minutes=2), confidence,
                                status, starts + timedelta(hours=4), ())

        seen = opportunity("same-orbit", 1, "observed_with_fire")
        delivered = opportunity("one", 2, "observed_with_no_fire_detected")
        other_heat = opportunity("two", 3, "observed_with_fire")
        missed = opportunity("three", 4, "data_not_received")
        stale = opportunity("old-elements", 5, "data_not_received", confidence="stale")
        coarse = opportunity("coarse", 6, "data_not_received", instrument="MODIS")
        pending = opportunity("pending", 7, "not_yet_due")

        def status(passes, hour):
            return event_status(passes, {"same-orbit"}, ZERO, ZERO + timedelta(hours=hour))["text"]

        self.assertEqual(status([seen, delivered], 5), "Seen in the last pass")
        self.assertEqual(status([seen, delivered], 6), "Not seen in 1 expected pass · cloud unknown")
        self.assertEqual(status([other_heat, delivered], 7), "Not seen in 2 expected passes · cloud unknown")
        self.assertEqual(status([pending, coarse, missed, stale, other_heat], 10), "No data received for 1 pass")

    def test_the_pass_that_saw_the_fire_is_never_counted_as_a_later_pass(self):
        def opportunity(key, satellite, minutes):
            starts = ZERO + timedelta(minutes=minutes)
            return PassEvidence(key, satellite, "VIIRS", starts, starts + timedelta(seconds=2), "fresh",
                                "observed_with_fire", starts + timedelta(hours=4), ())

        # The source cut the time to the minute and the key names no orbit.
        clusters = [{"pass_key": "NOAA-20|VIIRS|time|x", "satellite": "NOAA-20", "link_at": ZERO}]
        passes = [opportunity("same", "NOAA-20", 0.4), opportunity("other-satellite", "NOAA-21", 5),
                  opportunity("next-orbit", "NOAA-20", 101)]
        self.assertEqual(passes_with_fire(passes, clusters), {"same"})
        later = subsequent_passes(passes, passes_with_fire(passes, clusters), ZERO, ZERO + timedelta(days=1))
        self.assertEqual([p.pass_id for p in later], ["other-satellite", "next-orbit"])

    def test_one_pass_is_one_satellite_within_ten_minutes(self):
        def at(minutes):
            return ZERO + timedelta(minutes=minutes)

        # The third look is ten minutes after the second, so all three are one pass.
        looks = [("NOAA-20", at(0)), ("NOAA-20", at(4)), ("NOAA-20", at(14)), ("NOAA-20", at(24.1)),
                 ("NOAA-21", at(5)), ("NOAA-20", at(101))]
        starts = pass_starts(reversed(looks))
        self.assertEqual([starts[look] for look in looks], [at(0), at(0), at(0), at(24.1), at(5), at(101)])

    def test_a_pass_with_hotspots_beside_the_fire_never_counts_as_not_seen(self):
        def opportunity(key, hours, status):
            starts = ZERO + timedelta(hours=hours)
            return PassEvidence(key, "NOAA-20", "VIIRS", starts, starts + timedelta(minutes=2), "fresh", status,
                                starts + timedelta(hours=2), ())

        empty = opportunity("empty", 1, "observed_with_no_fire_detected")
        near = opportunity("near", 3, "hotspots_beside")
        later = opportunity("later", 6, "observed_with_no_fire_detected")
        as_of = ZERO + timedelta(days=1)
        self.assertEqual(event_status([empty, near], set(), ZERO, as_of), {
            "key": "fireEvent.hotspotsBeside", "count": 0, "text": "Hotspots beside this fire in the last pass"})
        self.assertEqual(event_status([empty, near, later], set(), ZERO, as_of)["text"],
                         "Not seen in 2 expected passes · cloud unknown")
        counts = coverage_metrics([empty, near, later], as_of)
        self.assertEqual(counts["delivered_no_detection"], 2)
        self.assertEqual([when for when, _ in counts["not_seen_passes"]], ["2023-05-02T01:01Z", "2023-05-02T06:01Z"])
        self.assertEqual(counts["beside_passes"], [["2023-05-02T03:01Z", "NOAA-20"]])
        self.assertNotIn("beside_passes", coverage_metrics([empty], as_of))

    def test_ambiguous_claims_use_mass_then_stable_keys(self):
        old = {
            "a": {"summary": {"first_seen": ZERO.isoformat(), "viirs_count": 2}},
            "b": {"summary": {"first_seen": ZERO.isoformat(), "viirs_count": 3}},
        }
        groups = {"left": {"viirs_count": 3}, "right": {"viirs_count": 3}}
        overlaps = {"a": Counter(left=1, right=1), "b": Counter(left=2, right=1)}
        chosen, parts = identity_claims(old, groups, overlaps)
        self.assertEqual(chosen, {"left": "b"})
        self.assertEqual(parts, {"a": ["left", "right"], "b": ["left", "right"]})
        old["a"]["summary"]["viirs_count"] = 3
        self.assertEqual(identity_claims(old, groups, overlaps)[0], {"left": "a"})

    def test_frp_keeps_sources_products_and_sensors_separate(self):
        def pixel(instrument, product, value, pass_key="pass-1"):
            return dict(instrument=instrument, satellite="fixture", source="firms", product=product,
                        pass_key=pass_key, frp_mw=value)

        counts, frp = sensor_metrics([
            pixel("VIIRS", "NRT", 2), pixel("VIIRS", "NRT", 3), pixel("VIIRS", "SP", 9),
            pixel("VIIRS", "NRT", 4, "pass-2"), pixel("MODIS", "NRT", 31),
            pixel("SLSTR", "FRP", None),
        ])
        self.assertEqual(counts, {"VIIRS": 2, "MODIS": 1, "SLSTR": 1})
        self.assertEqual([row["peak_pass_mw"] for row in frp["VIIRS"]], [5, 9])
        self.assertEqual(frp["MODIS"][0]["mean"], 31)
        self.assertIsNone(frp["SLSTR"][0]["peak_pass_mw"])


@unittest.skipUnless(os.getenv("FIMRA_EVENT_LEDGER_TEST") == "1", "requires a migrated test database")
class FireEventDatabaseTest(unittest.TestCase):
    def setUp(self):
        self.db = psycopg.connect(os.environ.get("FIMRA_DATABASE_URL", ""), row_factory=dict_row, autocommit=True)
        self.addCleanup(self.db.close)
        self.enterContext(self.db.transaction(force_rollback=True))
        self.db.execute("SET LOCAL TIME ZONE 'UTC'")
        self.db.execute("SELECT ensure_detection_partition('2023-05-01')")
        self.params = parameters_for(self.db, VERSION)
        self.clusters = {}

    def cluster(self, index, hour, *, shares=(True,), fixed=False, longitude=78.0):
        key = f"{index:064x}"
        when = ZERO + timedelta(hours=hour)
        pass_key = f"NOAA-20|VIIRS|time|{when.isoformat()}|{index}"
        tree = {"count": sum(share is not None for share in shares), "at_or_above_threshold": sum(
            share is True for share in shares)}
        self.db.execute("""
            INSERT INTO fire_pass_clusters (parameter_version, cluster_key, pass_key, pass_method, satellite,
                input_window, footprint, centroid, viirs_count, footprint_methods, frp_by_sensor, tree_cover,
                fixed_heat, state_lgd_code, state_name, district_lgd_code, district_name, sealed,
                link_observed_at, link_footprint)
            VALUES (%s, %s, %s, 'time', 'NOAA-20', tstzrange(%s, %s, '[]'),
                    ST_Multi(ST_MakeEnvelope(%s, 21, %s, 21.002, 4326)),
                    ST_SetSRID(ST_MakePoint(%s, 21.001), 4326), %s, ARRAY['fixture'], '{}', %s,
                    %s, 1, 'Fixture State', 2, 'Fixture District', true, %s, %s)
        """, (VERSION, key, pass_key, when, when, longitude, longitude + .002, longitude + .001, len(shares),
              Jsonb(tree), fixed, when, projected(box(longitude, 21, longitude + .002, 21.002).wkb).wkb))
        for member in range(len(shares)):
            det = self.db.execute("""
                INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at, geom, frp_mw)
                VALUES ('firms', 'VIIRS_NOAA20_NRT', 'N20', 'VIIRS', %s, %s,
                        ST_SetSRID(ST_MakePoint(%s, 21.001), 4326), %s)
                RETURNING id
            """, (f"event-fixture-{index}-{member}", when, longitude + .001, 2 + member)).fetchone()["id"]
            self.db.execute("INSERT INTO fire_cluster_members VALUES (%s, %s, %s, %s, %s, %s)",
                            (VERSION, key, det, when, det, when))
        self.clusters[key] = (when, pass_key, len(shares), tree["at_or_above_threshold"], fixed)
        return key

    def link(self, groups):
        self.db.execute("DELETE FROM fire_provisional_cluster_links WHERE parameter_version = %s", (VERSION,))
        self.db.execute("DELETE FROM fire_provisional_groups WHERE parameter_version = %s", (VERSION,))
        for key, clusters in groups.items():
            for cluster in clusters:
                when, pass_key, count, tree, fixed = self.clusters[cluster]
                self.db.execute("""
                    INSERT INTO fire_provisional_cluster_links
                    VALUES (%s, %s, %s, %s, %s, %s, NULL, 'new', ARRAY[]::text[], %s, %s, %s, 0, 0, 12, 12)
                """, (VERSION, when.date(), cluster, pass_key, when, key, count, tree, fixed))
        save_groups(self.db, VERSION, sorted(groups), self.params)
        self.db.execute("""
            INSERT INTO fire_link_days
            SELECT parameter_version, day, revision, false, 'fixture'
            FROM fire_link_input_days WHERE parameter_version = %s
            ON CONFLICT (parameter_version, day) DO UPDATE
            SET viirs_revision = excluded.viirs_revision, needs_link = false, coarse_token = excluded.coarse_token
        """, (VERSION,))
        # Each test models multiple committed link checkpoints inside an outer
        # rollback, so use an explicit wake-up even when PostgreSQL reuses its xid.
        self.db.execute("UPDATE fire_event_dirty_groups SET ready_at = '-infinity'")

    def drain(self, *, as_of=AS_OF, reverse=False):
        return drain_batch(self.db, VERSION, self.params, as_of, reverse=reverse)

    def current(self, key):
        return self.db.execute("""
            SELECT c.*, ST_IsValid(c.footprint) AS valid_footprint FROM fire_event_current c
            JOIN fire_events e USING (event_id) WHERE e.group_key = %s
        """, (key,)).fetchone()

    def test_seal_idempotent_retry_and_earlier_archive_input(self):
        later = self.cluster(1, 6)
        self.link({later: [later]})
        self.db.execute("DELETE FROM fire_event_dirty_groups")
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date()), 1)
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date()), 0)
        self.assertEqual(self.drain(as_of=ZERO + timedelta(hours=9)), 0)
        self.assertIsNone(self.current(later))
        self.assertEqual(self.drain(), 1)
        before = self.current(later)
        self.assertRegex(before["event_id"], r"^IN-2023-[A-Z2-7]{26}$")
        self.link({later: [later]})
        self.assertEqual(self.drain(), 0)
        self.assertIs(self.drain(), False)

        earlier = self.cluster(2, -1)
        self.link({earlier: [earlier, later]})
        self.db.execute("UPDATE fire_link_days SET needs_link = true WHERE day = %s", ((ZERO - timedelta(days=1)).date(),))
        self.assertEqual(self.drain(), 0)
        self.assertEqual(self.current(later)["event_id"], before["event_id"])
        self.link({earlier: [earlier, later]})
        self.assertEqual(self.drain(), 1)
        revised = self.current(earlier)
        self.assertEqual(revised["event_id"], before["event_id"])
        self.assertEqual(revised["revision"], 2)
        self.assertEqual(revised["summary"]["first_seen"], (ZERO - timedelta(hours=1)).isoformat())
        self.assertEqual(revised["summary"]["pass_count_by_sensor"], {"VIIRS": 2})
        audit = self.db.execute("""
            SELECT reason, changed_fields, input_watermark FROM fire_event_revisions WHERE event_id = %s AND revision = 2
        """, (before["event_id"],)).fetchone()
        self.assertEqual(audit["reason"], "late_data")
        self.assertIn("first_seen", audit["changed_fields"])
        self.assertTrue(audit["input_watermark"]["link_days"])
        self.assertTrue(revised["valid_footprint"])

    def test_coarse_attachment_changes_frp_without_changing_the_viirs_clock_or_outline(self):
        key = self.cluster(1, 0)
        self.link({key: [key]})
        self.assertEqual(self.drain(), 1)
        before = self.current(key)
        when = ZERO + timedelta(hours=1)
        det = self.db.execute("""
            INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at, geom, frp_mw)
            VALUES ('firms', 'MODIS_NRT', 'Aqua', 'MODIS', 'fixture-modis', %s,
                    ST_SetSRID(ST_MakePoint(78, 21), 4326), 42) RETURNING id
        """, (when,)).fetchone()["id"]
        self.db.execute("""
            INSERT INTO fire_provisional_coarse_links
            VALUES (%s, %s, 'fixture-modis', %s, %s, 'MODIS', 'attached', %s, ARRAY[%s], true)
        """, (VERSION, ZERO.date(), det, when, key, key))
        self.assertEqual(self.drain(), 1)
        after = self.current(key)
        self.assertEqual(after["event_id"], before["event_id"])
        self.assertEqual(after["summary"]["last_seen"], before["summary"]["last_seen"])
        self.assertEqual(after["footprint"], before["footprint"])
        self.assertEqual(after["summary"]["pass_count_by_sensor"], {"VIIRS": 1, "MODIS": 1})
        self.assertEqual(after["summary"]["frp_by_sensor"]["MODIS"][0]["peak_pass_mw"], 42)
        products = self.db.execute("""
            SELECT revision, footprint, area_m2 FROM fire_event_pass_metrics WHERE event_id = %s ORDER BY revision
        """, (after["event_id"],)).fetchall()
        self.assertEqual([row["revision"] for row in products], [1, 2])
        self.assertEqual(products[0]["footprint"], after["footprint"])
        self.assertEqual(products[1]["footprint"], products[0]["footprint"])
        self.assertGreater(products[1]["area_m2"], 40_000)
        frp = self.db.execute("""
            SELECT frp_by_sensor FROM fire_event_products WHERE (event_id, revision) = (%s, 2)
        """, (after["event_id"],)).fetchone()["frp_by_sensor"]
        self.assertEqual({row["instrument"]: row["passes"][0]["sum_mw"] for row in frp}, {"MODIS": 42, "VIIRS": 2})

    def test_meteosat_links_unique_large_events_and_revises_separate_products(self):
        self.db.execute("""
            INSERT INTO fire_map_thresholds VALUES ('fixture-meteosat', 'fixture', 'fixture', 50);
            INSERT INTO fire_map_threshold_setting VALUES (true, 'fixture-meteosat')
            ON CONFLICT (singleton) DO UPDATE SET version = excluded.version;
            INSERT INTO fixed_heat_sites (grid_x, grid_y, geom, reference_version, share_method_version,
                                         detector_version, evidence, review_status)
            SELECT cell[1], cell[2], point, 'fixture', 'fixture', 'fixture', '{}', 'confirmed'
            FROM (SELECT point, fixed_heat_cell(point) AS cell
                  FROM (SELECT ST_SetSRID(ST_Point(77.998, 20.985), 4326) AS point) p) q;
        """)

        def pixel(line, stamp, west, south, power):
            detection = self.db.execute("""
                INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at, geom, frp_mw)
                VALUES ('lsasaf', 'SEVIRI_IODC_FRP', 'Meteosat-9', 'SEVIRI', %s, %s,
                        ST_SetSRID(ST_MakePoint(%s, %s), 4326), %s) RETURNING id
            """, (f"fixture-iodc:{stamp.isoformat()}:{line}", stamp, west + .016, south + .016, power)).fetchone()["id"]
            self.db.execute("""
                INSERT INTO lsasaf_footprints VALUES (%s, %s, %s, 200, ST_MakeEnvelope(%s, %s, %s, %s, 4326))
            """, (detection, stamp, line, west, south, west + .032, south + .032))
            return detection

        west = [self.cluster(n, n - 1, shares=(True, True, True)) for n in (1, 2, 3)]
        east = [self.cluster(n, n - 4, longitude=78.032, shares=(True, True, True)) for n in (4, 5, 6)]
        small = self.cluster(7, 1, longitude=78.1)
        self.link({west[0]: west, east[0]: east, small: [small]})
        stamp = ZERO + timedelta(hours=1)
        modis = self.db.execute("""
            INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at, geom, frp_mw)
            VALUES ('firms', 'MODIS_NRT', 'Aqua', 'MODIS', 'fixture-iodc-modis', %s,
                    ST_SetSRID(ST_Point(78.001, 21.001), 4326), 42) RETURNING id
        """, (stamp,)).fetchone()["id"]
        self.db.execute("""
            UPDATE detection_enrichment
            SET generated_footprint = ST_Multi(ST_MakeEnvelope(78, 21, 78.002, 21.002, 4326)),
                footprint_version = 'synthetic', footprint_method = 'synthetic'
            WHERE (detection_id, observed_at) = (%s, %s)
        """, (modis, stamp))
        west_a = pixel(100, stamp, 77.973, 21.001, 6)
        west_b = pixel(101, stamp, 77.975, 21.001, 8)
        east_a = pixel(102, stamp, 78.029, 21.001, 90)
        overlap = pixel(103, stamp, 78.001, 21.001, 200)
        small_a = pixel(104, stamp, 78.099, 21.001, 200)
        pixel(105, stamp, 77.984, 20.978, 200)  # Touches the confirmed heat cell.
        for hours in (-24, -12, -6, 0):
            pixel(106, stamp + timedelta(hours=hours), 77.974, 21.001, 200)

        def refresh():
            state = {"coarse_token": None}
            process_coarse(self.db, VERSION, ZERO.date(), self.params, state, meteosat=True)
            self.db.execute("UPDATE fire_event_dirty_groups SET ready_at = '-infinity'")
            return self.drain()

        self.assertEqual(refresh(), 3)
        outcomes = {row["detection_id"]: (row["group_key"], row["outcome"])
                    for row in self.db.execute("SELECT * FROM fire_provisional_coarse_links WHERE instrument = 'SEVIRI'")}
        self.assertEqual(outcomes, {
            west_a: (west[0], "attached"), west_b: (west[0], "attached"), east_a: (east[0], "attached"),
            overlap: (None, "ambiguous"), small_a: (None, "unmatched"),
        })

        def products(key, revision):
            return self.db.execute("""
                SELECT frp_by_sensor, meteosat FROM fire_event_products WHERE (event_id, revision) = (%s, %s)
            """, (self.current(key)["event_id"], revision)).fetchone()

        first = products(west[0], 1)
        self.assertEqual(first["meteosat"]["rows"], [
            {"observed_at": stamp.isoformat(), "pixel_count": 2, "sum_mw": 14, "missing_frp_count": 0},
        ])
        self.assertEqual(products(east[0], 1)["meteosat"]["rows"][0]["sum_mw"], 90)
        self.assertIsNone(products(small, 1)["meteosat"])
        self.assertEqual({item["instrument"]: item["passes"][0]["sum_mw"] for item in first["frp_by_sensor"]},
                         {"MODIS": 42, "VIIRS": 9})

        later = stamp + timedelta(minutes=15)
        pixel(100, later, 77.973, 21.001, None)
        self.assertEqual(refresh(), 1)
        next_series = products(west[0], 2)["meteosat"]
        self.assertEqual(next_series["first_detected_at"], stamp.isoformat())
        self.assertEqual(next_series["last_detected_at"], later.isoformat())
        self.assertEqual(next_series["pixel_count"], 3)
        self.assertEqual(next_series["rows"][-1],
                         {"observed_at": later.isoformat(), "pixel_count": 1, "sum_mw": None, "missing_frp_count": 1})
        self.assertEqual(products(west[0], 1), first)
        self.assertEqual(self.current(east[0])["revision"], 1)
        self.assertEqual(refresh(), 0)

        # Model a corrected link and a batch with only its destination ready.
        # The old owner must relinquish the pixel in the same revision batch.
        self.db.execute("""
            UPDATE fire_provisional_coarse_links SET group_key = %s, candidate_group_keys = ARRAY[%s]
            WHERE detection_id = %s
        """, (east[0], east[0], west_a))
        self.db.execute("INSERT INTO fire_event_dirty_groups (parameter_version, group_key) VALUES (%s, %s)",
                        (VERSION, east[0]))
        self.assertEqual(self.drain(), 2)
        self.assertEqual(products(west[0], 3)["meteosat"]["rows"][0]["sum_mw"], 8)
        self.assertEqual(products(east[0], 2)["meteosat"]["rows"][0]["sum_mw"], 96)
        owners = self.db.execute("""
            SELECT event_id FROM fire_event_meteosat_members WHERE detection_id = %s
        """, (west_a,)).fetchall()
        self.assertEqual(owners, [{"event_id": self.current(east[0])["event_id"]}])

    def test_products_backfill_current_revision_and_repeat_is_idempotent(self):
        key = self.cluster(1, 0, shares=(True, True))
        self.link({key: [key]})
        self.assertEqual(self.drain(), 1)
        event = self.current(key)
        event_id = event["event_id"]
        self.db.execute("DELETE FROM fire_event_pass_metrics WHERE event_id = %s", (event_id,))
        self.db.execute("DELETE FROM fire_event_products WHERE event_id = %s", (event_id,))
        self.assertEqual(enqueue_products_day(self.db, VERSION, ZERO.date()), 1)
        self.assertEqual(self.drain(), 0)
        self.assertEqual(enqueue_products_day(self.db, VERSION, ZERO.date()), 0)
        self.assertIs(self.drain(), False)
        self.link({key: [key]})
        self.assertEqual(self.drain(), 0)
        rows = self.db.execute("""
            SELECT revision, viirs_count, ST_IsValid(footprint) AS valid
            FROM fire_event_pass_metrics WHERE event_id = %s
        """, (event_id,)).fetchall()
        self.assertEqual(rows, [{"revision": 1, "viirs_count": 2, "valid": True}])
        self.assertEqual(self.current(key)["revision"], 1)

    def test_backfill_does_not_requeue_groups_drained_for_a_later_day(self):
        early = self.cluster(1, 0)
        later = self.cluster(2, 24)
        self.link({early: [early], later: [later]})
        day = ZERO.date()
        later_day = day + timedelta(days=1)
        with patch("fire_events.run_batch", side_effect=lambda *_: self.drain()) as drain:
            backfill(self.db, VERSION, self.params, day, later_day + timedelta(days=1), 0)
        # The first day drains both groups. The next day only checks the queue.
        self.assertEqual(drain.call_count, 3)
        self.assertEqual(self.current(later)["revision"], 1)
        self.assertIs(self.drain(), False)
        self.assertEqual(enqueue_day(self.db, VERSION, later_day, refresh=True), 1)
        self.assertEqual(self.drain(), 0)

        extra = self.cluster(3, 26)
        self.link({early: [early], later: [later, extra]})
        self.assertEqual(enqueue_day(self.db, VERSION, later_day), 0)
        self.assertEqual(self.drain(), 1)
        self.assertEqual(self.current(later)["revision"], 2)

    def test_two_pieces_of_one_satellite_pass_count_once(self):
        key = self.cluster(1, 0, shares=(True, True))
        piece = self.cluster(2, 9 / 60, shares=(True,) * 7)
        self.link({key: [key, piece]})
        self.assertEqual(self.drain(), 1)
        event = self.current(key)
        self.assertEqual((event["summary"]["tier"], event["summary"]["pass_count_by_sensor"]), ("sighting", {"VIIRS": 1}))
        self.assertEqual(event["summary"]["viirs_count"], 9)
        passes = self.db.execute("SELECT observed_at, viirs_count FROM fire_event_pass_metrics").fetchall()
        self.assertEqual(passes, [{"observed_at": ZERO, "viirs_count": 9}])
        frp = self.db.execute("SELECT frp_by_sensor FROM fire_event_products").fetchone()["frp_by_sensor"]
        self.assertEqual([len(series["passes"]) for series in frp], [1])

        # The next pass is a second look. A recount repairs the count that an older version stored.
        later = self.cluster(3, 1.7)
        self.link({key: [key, piece, later]})
        group = "SELECT pass_count, tier FROM fire_provisional_groups WHERE group_key = %s"
        self.assertEqual(self.db.execute(group, (key,)).fetchone(), {"pass_count": 2, "tier": "tracked"})
        self.assertEqual(self.drain(), 1)
        self.db.execute("UPDATE fire_provisional_groups SET pass_count = 3, tier = 'large' WHERE group_key = %s", (key,))
        self.db.execute("DELETE FROM fire_event_dirty_groups")
        threshold = {"tree_cover_threshold": 50, "reference_version": "fixture", "share_method_version": "fixture"}
        with patch("fire_links.settings", return_value=(threshold, [])), patch("fire_links.transaction_settings"), \
                patch("fire_links.COUNT_CLUSTERS", "SELECT 1"):
            self.assertEqual(recount_day(self.db, VERSION, ZERO.date(), self.params), 1)
            self.assertEqual(self.db.execute(group, (key,)).fetchone(), {"pass_count": 2, "tier": "tracked"})
            self.db.execute("UPDATE fire_event_dirty_groups SET ready_at = '-infinity'")
            self.assertEqual(self.drain(), 0)
            self.assertEqual(recount_day(self.db, VERSION, ZERO.date(), self.params), 0)

    def test_a_later_pass_with_hotspots_near_the_fire_is_beside_it(self):
        key = self.cluster(1, 0)
        self.link({key: [key]})
        self.assertEqual(self.drain(as_of=ZERO + timedelta(hours=5)), 1)

        def opportunity(name, hours, satellite="NOAA-20"):
            begins = ZERO + timedelta(hours=hours)
            return PassEvidence(name, satellite, "VIIRS", begins, begins + timedelta(minutes=2), "fresh",
                                "observed_with_fire", begins + timedelta(hours=4), ())

        def hotspot(name, hours, metres, *, satellite="N20", minutes=1):
            # The fire covers about 200 m to the east of 78.0. Its point is the middle of a 400 m pixel.
            self.db.execute("""
                INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at, geom, scan_m, track_m)
                VALUES ('noaa_nodd', 'VIIRS_NOAA20_EFIRE', %s, 'VIIRS', %s, %s, ST_SetSRID(ST_MakePoint(%s, 21.001), 4326),
                        400, 400)
            """, (satellite, "beside-" + name, ZERO + timedelta(hours=hours, minutes=minutes),
                  78.002 + (metres + 200) / 103_900))

        # After one hour the linking distance is 700 m, and after 12 hours it is 3 km.
        hotspot("near", 1, 650)
        hotspot("too-far-yet", 2, 1200)
        hotspot("near-later", 12, 2900)
        hotspot("ten-km", 24, 10_000)
        hotspot("other-satellite", 25, 100, satellite="N21")
        hotspot("other-time", 26, 100, minutes=30)
        passes = [opportunity("one", 1), opportunity("two", 2), opportunity("three", 12), opportunity("four", 24),
                  opportunity("five", 25), opportunity("six", 26)]
        enqueue_day(self.db, VERSION, ZERO.date(), refresh=True)
        with patch("fire_events.expected_passes_batch", return_value={key: passes}):
            self.assertEqual(self.drain(), 1)
        event = self.current(key)
        self.assertEqual(event["summary"]["status"]["text"], "Not seen in 4 expected passes · cloud unknown")
        coverage = self.db.execute("SELECT coverage FROM fire_event_products WHERE (event_id, revision) = (%s, %s)",
                                   (event["event_id"], event["revision"])).fetchone()["coverage"]
        self.assertEqual(coverage["beside_passes"], [["2023-05-02T01:01Z", "NOAA-20"], ["2023-05-02T12:01Z", "NOAA-20"]])
        self.assertEqual([when[8:13] for when, _ in coverage["not_seen_passes"]], ["02T02", "03T00", "03T01", "03T02"])

        enqueue_day(self.db, VERSION, ZERO.date(), refresh=True)
        with patch("fire_events.expected_passes_batch", return_value={key: passes[:3]}):
            self.assertEqual(self.drain(), 1)
        self.assertEqual(self.current(key)["summary"]["status"]["key"], "fireEvent.hotspotsBeside")

    def test_archive_delivery_refresh_keeps_id_and_revises_status(self):
        key = self.cluster(1, 0)
        self.link({key: [key]})
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date()), 0)
        begins = ZERO + timedelta(days=1)
        ends = begins + timedelta(minutes=2)
        due = ends + timedelta(hours=4)
        missed = PassEvidence("next-pass", "NOAA-20", "VIIRS", begins, ends, "fresh", "data_not_received", due, ())
        received = PassEvidence("next-pass", "NOAA-20", "VIIRS", begins, ends, "fresh",
                                "observed_with_no_fire_detected", due, ())
        with patch("fire_events.expected_passes_batch", return_value={key: [missed]}):
            self.assertEqual(self.drain(), 1)
        before = self.current(key)
        self.assertEqual(before["summary"]["status"]["text"], "No data received for 1 pass")
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date()), 0)
        earlier = replace(received, pass_id="earlier-pass", starts_at=begins - timedelta(hours=1),
                          ends_at=ends - timedelta(hours=1), due_at=due - timedelta(hours=1))
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date(), refresh=True), 1)
        with patch("fire_events.expected_passes_batch", return_value={key: [earlier, missed]}):
            self.assertEqual(self.drain(), 1)
        mixed = self.current(key)
        self.assertEqual(mixed["summary"]["status"], before["summary"]["status"])
        self.assertEqual(mixed["revision"], before["revision"] + 1)
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date(), refresh=True), 1)
        with patch("fire_events.expected_passes_batch", return_value={key: [received]}):
            self.assertEqual(self.drain(), 1)
        after = self.current(key)
        self.assertEqual(after["event_id"], before["event_id"])
        # A second change to the passes refreshes the same revision.
        self.assertEqual(after["revision"], mixed["revision"])
        self.assertGreater(after["sequence"], mixed["sequence"])
        self.assertEqual(after["summary"]["status"]["text"], "Not seen in 1 expected pass · cloud unknown")
        counts = self.db.execute("""
            SELECT coverage FROM fire_event_products WHERE event_id = %s ORDER BY revision
        """, (after["event_id"],)).fetchall()
        self.assertEqual([row["coverage"]["missed_or_not_delivered"] for row in counts], [1, 0])
        self.assertEqual([row["coverage"]["delivered_no_detection"] for row in counts], [0, 1])

    def test_later_passes_refresh_one_revision_until_the_fire_changes(self):
        key = self.cluster(1, 0)
        self.link({key: [key]})
        passes = []

        def refresh(count, *, status="observed_with_no_fire_detected"):
            passes[:] = [PassEvidence(f"pass-{n}", "NOAA-21", "VIIRS", ZERO + timedelta(hours=6 * n),
                                      ZERO + timedelta(hours=6 * n, minutes=2), "fresh", status,
                                      ZERO + timedelta(hours=6 * n + 4), ()) for n in range(1, count + 1)]
            enqueue_day(self.db, VERSION, ZERO.date(), refresh=True)
            with patch("fire_events.expected_passes_batch", return_value={key: passes}):
                return self.drain()

        def ledger():
            return self.db.execute("""
                SELECT r.revision, r.sequence, r.reason, r.changed_fields, r.summary, p.input_digest, p.coverage,
                       r.input_watermark->'delivery_passes' AS watermark,
                       (SELECT count(*) FROM fire_event_pass_metrics m
                        WHERE (m.event_id, m.revision) = (r.event_id, r.revision)) AS metrics
                FROM fire_event_revisions r LEFT JOIN fire_event_products p USING (event_id, revision)
                JOIN fire_events e USING (event_id) WHERE e.group_key = %s ORDER BY r.revision
            """, (key,)).fetchall()

        self.assertEqual(refresh(0), 1)
        first = ledger()
        self.assertEqual(refresh(1), 1)
        self.assertEqual(refresh(2), 1)
        self.assertEqual(refresh(2), 0)
        rows = ledger()
        self.assertEqual([row["reason"] for row in rows], ["initial", "coverage"])
        self.assertEqual(rows[0], first[0])
        self.assertEqual(rows[1]["changed_fields"], ["pass_products", "status"])
        self.assertEqual(rows[1]["summary"]["status"]["count"], 2)
        self.assertEqual({**rows[1]["summary"], "status": None}, {**rows[0]["summary"], "status": None})
        self.assertEqual(rows[1]["coverage"]["not_seen_passes"],
                         [[(ZERO + timedelta(hours=6 * n, minutes=1)).strftime("%Y-%m-%dT%H:%MZ"), "NOAA-21"]
                          for n in (1, 2)])
        self.assertEqual(len(rows[1]["watermark"]), 2)
        self.assertEqual([row["metrics"] for row in rows], [1, 1])

        # Records from before the list was kept gain it without a new revision.
        self.db.execute("""
            UPDATE fire_event_products SET coverage = %s, input_digest = %s WHERE event_id = %s AND revision = 2
        """, (Jsonb({"old": True}), self.saved_digest(key, {"old": True}), self.current(key)["event_id"]))
        self.assertEqual(refresh(2), 1)
        self.assertEqual([(r["revision"], r["coverage"], r["input_digest"]) for r in ledger()],
                         [(r["revision"], r["coverage"], r["input_digest"]) for r in rows])

        # A change to the fire itself always gets its own revision, and the
        # passes after it start a new coverage revision.
        later = self.cluster(2, 3)
        self.link({key: [key, later]})
        self.assertEqual(refresh(2), 1)
        self.assertEqual(refresh(3), 1)
        self.assertEqual(refresh(4), 1)
        rows = ledger()
        self.assertEqual([row["reason"] for row in rows], ["initial", "coverage", "late_data", "coverage"])
        self.assertEqual([row["summary"]["status"]["count"] for row in rows], [0, 2, 2, 4])
        sequences = [row["sequence"] for row in rows]
        self.assertEqual(sequences, sorted(sequences))

        # Lineage points at the refreshed revision when the fire then merges.
        other = self.cluster(3, -1, longitude=78.004)
        self.link({key: [key, later], other: [other]})
        self.assertEqual(self.drain(), 2)
        self.link({other: [other, key, later]})
        self.assertEqual(self.drain(), 2)
        edge = self.db.execute("""
            SELECT l.predecessor_revision, r.reason FROM fire_event_lineage l
            JOIN fire_event_revisions r ON (r.event_id, r.revision) = (l.predecessor_id, l.predecessor_revision)
        """).fetchone()
        self.assertEqual(edge, {"predecessor_revision": 4, "reason": "coverage"})

    def saved_digest(self, key, coverage):
        event = self.current(key)
        row = self.db.execute("""
            SELECT progression, frp_by_sensor FROM fire_event_products WHERE (event_id, revision) = (%s, %s)
        """, (event["event_id"], event["revision"])).fetchone()
        clusters, members, _ = load_evidence(self.db, VERSION, {key: None})
        rows = [(p.pass_key, p.observed_at, p.satellite, p.viirs_count, list(p.footprint_methods), geometry_hex(p.shape))
                for p in ordered_outlines(clusters[key], members[key])]
        return product_digest(rows, row["progression"], row["frp_by_sensor"], coverage, None, ())

    def test_merge_split_remerge_and_tombstone_chain(self):
        a, extra, b, older = (self.cluster(i, hour, longitude=78.0 + i * .002)
                              for i, hour in ((1, 0), (2, 3), (3, 1), (4, -1)))
        self.link({a: [a, extra], b: [b], older: [older]})
        self.assertEqual(self.drain(reverse=True), 3)
        root, lost, earliest = (self.current(key)["event_id"] for key in (a, b, older))
        self.link({a: [a, extra, b], older: [older]})
        self.assertEqual(self.drain(), 2)
        self.assertEqual(self.current(a)["event_id"], root)

        self.link({b: [b], a: [a, extra], older: [older]})
        self.assertEqual(self.drain(reverse=True), 2)
        branch = self.current(b)["event_id"]
        self.assertNotEqual(branch, lost)
        self.assertEqual(self.current(a)["event_id"], root)
        self.assertEqual(self.db.execute("SELECT count(*) AS n FROM fire_event_lineage WHERE relation = 'split'")
                         .fetchone()["n"], 2)

        self.link({a: [a, extra, b], older: [older]})
        self.assertEqual(self.drain(), 2)
        self.link({older: [older, a, extra, b]})
        self.assertEqual(self.drain(), 2)
        self.assertEqual(self.current(older)["event_id"], earliest)
        for event_id in (lost, branch, root, earliest):
            resolved = self.db.execute("SELECT resolve_fire_event_id(%s) AS survivor", (event_id,)).fetchone()
            self.assertEqual(resolved["survivor"], earliest)
        revisions = self.db.execute("""
            SELECT array_agg(revision ORDER BY sequence) AS seen FROM fire_event_revisions GROUP BY event_id
        """)
        for row in revisions:
            self.assertEqual(row["seen"], list(range(1, len(row["seen"]) + 1)))
        with self.assertRaises(psycopg.errors.RaiseException), self.db.transaction():
            self.db.execute("""
                UPDATE fire_events SET merged_into = %s, group_key = NULL, next_status_at = NULL WHERE event_id = %s
            """, (lost, earliest))
        with self.assertRaises(psycopg.errors.CheckViolation), self.db.transaction():
            self.db.execute("""
                INSERT INTO fire_event_lineage
                SELECT successor_id, successor_revision, successor_sequence, predecessor_id,
                       predecessor_revision, predecessor_sequence, relation FROM fire_event_lineage LIMIT 1
            """)
        expected = replay(self.db, VERSION, self.params, {older}, AS_OF, reverse=False, prior_ids=[earliest])
        self.assertEqual(expected, replay(self.db, VERSION, self.params, {older}, AS_OF, reverse=True,
                                          prior_ids=[earliest]))

    def test_unknown_tree_cover_and_stationary_heat(self):
        low = self.cluster(1, 0, shares=(True, None, None))
        half = self.cluster(2, 1, shares=(True, None), fixed=True)
        self.link({low: [low], half: [half]})
        self.assertEqual(self.drain(), 2)
        self.assertFalse(self.current(low)["summary"]["public_eligible"])
        stationary = self.current(half)["summary"]
        self.assertTrue(stationary["public_eligible"])
        self.assertTrue(stationary["stationary_heat"])
        self.assertFalse(stationary["rank_eligible"])
        # Only the public group is queued again when the refresh is for the public map.
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date(), refresh=True, public_only=True), 1)
        self.assertEqual([row["group_key"] for row in self.db.execute("SELECT group_key FROM fire_event_dirty_groups")], [half])
        self.assertEqual(enqueue_day(self.db, VERSION, ZERO.date(), refresh=True), 2)
        _, tier, _ = group_attributes(self.params, 10, 10, 10, False, (0, 0, 10, 10))
        self.assertEqual(tier, "persistent_stationary_heat")
