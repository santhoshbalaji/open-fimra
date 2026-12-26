"""Synthetic policy, size and checkpoint tests for the static event publisher."""

import base64
import gzip
import hashlib
import json
import os
import tempfile
import unittest
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

from psycopg.sql import Identifier, SQL
from psycopg.types.json import Jsonb
from shapely import Point, Polygon, STRtree, box
from shapely.geometry import shape

import publication_event_inputs as inputs
import publication_events as events
import publish_fire_map as publisher
import test_publish_fire_map as base
from fire_clusters import VERSION
from fire_event_state import allocation
from fire_event_weather import summarize_passes
from publication_dossier import (
    MAX_FRP_ROWS, MAX_METEOSAT_ROWS, MAX_PASSES, MAX_STEPS, PASS_BYTES, SUMMARY_BYTES,
    event_context, footprint_context, products_detail,
)
from publication_briefs import week_key
from publication_area_cache import IST
from publication_events import (
    HOME_BYTES, LISTING_BYTES, OUTLINE_BYTES, ID, bounded_summary, event_core, event_detail, event_prefix, id_shards,
    json_bytes, outline, pass_series,
)
from publication_files import digest, read_json, sha256
from publication_imagery import imagery_snapshots, snapshot_frame
from publish_fire_map import publish
from steady_heat import SteadyPlaces
from test_steady_heat import cells_near
from test_publish_fire_map import (
    MASK, NOW, POLICY, PRIVATE_TOKEN, PRIVATE_VERTEX, database, database_role,
    synthetic_admin_version, threshold,
)

STAMP = NOW - timedelta(hours=8)


def summary(**values):
    return {
        "first_seen": STAMP.isoformat(), "last_seen": STAMP.isoformat(),
        "viirs_count": 6, "tree_cover_count": 3, "tier": "tracked", "stationary_heat": False,
        "lineage_state": "current", "state_name": "Demo State", "district_name": "Demo District",
        "state_lgd_code": 9001, "district_lgd_code": 9101,
        "status": {"key": "fireEvent.seenLastPass", "count": 0, "text": PRIVATE_TOKEN},
        "pass_count_by_sensor": {"VIIRS": 2, "MODIS": 1, "SLSTR": 1, PRIVATE_TOKEN: 7},
        "frp_by_sensor": {
            instrument: [dict(satellite=satellite, source=source, product=product, count=1 if frp else 0,
                              min=frp, max=frp, mean=frp, peak_pass_mw=frp, private=PRIVATE_TOKEN)]
            for instrument, satellite, source, product, frp in [
                ("VIIRS", "NOAA-20", "noaa_nodd", "VIIRS_NOAA20_EFIRE", 8),
                ("MODIS", "Terra", "firms", "MODIS_NRT", 23),
                ("SLSTR", "Sentinel-3A", "cdse", "SLSTR_S3A_FRP", None),
            ]
        },
        "private_admin": {"type": "Point", "coordinates": PRIVATE_VERTEX, "text": PRIVATE_TOKEN},
        **values,
    }


def identity(number):
    return allocation(VERSION, f"synthetic-event-{number}", STAMP)


def resolve(root, pointer, event_id):
    key = events.indexed_event(root, pointer["events"]["id_index"], event_id)
    return root / "v" / key / "events" / event_id / "summary.json" if key else None


def event_query_fixture(db, rows, dirty=(), history=(), context_dirty=(), floor="0"):
    by_id = {row["event_id"]: row for row in rows}
    history = tuple(history)

    def execute(query, params=()):
        if query == inputs.REBUILD_IDS:
            after, limit = params
            return [{"event_id": event_id} for event_id in sorted(by_id) if event_id > after][:limit]
        if query == inputs.DEPENDENT_ALIASES:
            return [{"event_id": event_id} for event_id in params[0]]
        if query == inputs.MERGE_TARGETS:
            return [row for row in rows if row["merged_into"]]
        if query in (inputs.RECENT_ROWS, inputs.REBUILD_RECENT):
            season_start, lower, upper = params
            available = (*rows, *history) if query == inputs.RECENT_ROWS else rows
            return [row for row in available if row["summary"].get("tier") in events.TIERS
                    and events.in_page_scope(row["summary"], season_start)
                    and lower <= datetime.fromisoformat(row["summary"]["last_seen"]) <= upper]
        if query == inputs.LARGE_ROWS:
            return [dict(row, current=not row["merged_into"])
                    for row in rows if row["summary"]["tier"] == "large"]
        if query in (inputs.CANDIDATE_ROWS, inputs.TOKEN_ROWS, inputs.RENDER_SUMMARIES):
            return [by_id[event_id] for event_id in params[0] if event_id in by_id]
        if query == inputs.SCOPE_ROWS:
            start, event_ids = params
            return [dict(row, in_scope=events.in_page_scope(row["summary"], start))
                    for event_id in event_ids if (row := by_id.get(event_id))]
        if query == "SELECT event_id FROM fire_events":
            return rows
        if query == inputs.WATERMARK:
            return MagicMock(**{"fetchone.return_value": {"seen": max(params[0], floor, key=int),
                                                         "pending": [], "floor": floor}})
        if query == inputs.EVENT_CHANGES:
            return [{"event_id": event_id} for event_id in dirty]
        if query == inputs.CONTEXT_CHANGES:
            return [{"event_id": event_id} for event_id in context_dirty]
        return MagicMock(**{"fetchall.return_value": []})

    db.execute.side_effect = execute


class EventRebuildTests(unittest.TestCase):
    def setUp(self):
        storage = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(storage)
        (self.root / ".publisher").mkdir()
        self.db = MagicMock()
        self.history = {}

    def rebuild(self, rows, previous=None, *, limit=1, context=None, dirty=(), cutoff=NOW, full_scan=False,
                scope="all", context_dirty=(), floor="0", ground_reports=None, steady=None, large=None, crops=None):
        self.db.reset_mock()
        current = {(row["event_id"], row["sequence"]): row for row in rows}
        self.history.update(current)
        event_query_fixture(self.db, rows, dirty,
                            (self.history[key] for key in self.history.keys() - current.keys()), context_dirty, floor)
        shape = box(77.11, 22.12, 77.12, 22.13)
        details = dict(history=[], progression=None, passes=[], first_footprint=None)
        self.context_ids = []

        def read_context(_, ids, *_args, **_options):
            self.context_ids.extend(ids)
            sample = {"sampling_version": context}
            if context == "synthetic-v1":
                sample["terrain"] = {"elevation_m": [10, 20]}
            return dict.fromkeys(ids, sample) if context else {}

        with (
            patch.multiple(events, read_context=read_context, member_keys=lambda *_: {},
                           read_detail_rows=lambda _, ids: dict.fromkeys(ids, details),
                           read_footprints=lambda *_: {"inside": shape.wkb, "outside": box(0, 0, 1, 1).wkb}),
            patch.object(events, "event_detail", wraps=events.event_detail) as render,
        ):
            catalogue, pointer, sources, _, progress = events.build_events(
                self.db, self.root, cutoff, MASK, [], POLICY, previous, context_version=context, limit=limit,
                full_scan=full_scan, event_scope=scope, ground_reports=ground_reports,
                steady=steady, large=large, crops=crops)
        return catalogue, {"events": pointer}, sources, progress, render.call_count

    def ledger_rows(self):
        return [dict(event_id=identity(2100 + n)[0], revision=1, sequence=n + 1, reason="initial",
                     summary=summary(last_seen=(NOW - timedelta(hours=n + 1)).isoformat()), merged_into=None,
                     parameter_version=VERSION, footprint_key="inside", alias_footprint=None, input_digest=None,
                     era5_weather=None, gfs_weather=None, has_meteosat=False, recorded_at=STAMP)
                for n in range(3)]

    def test_ground_reports_follow_catalogue_scope_and_retract_without_rendering(self):
        rows = self.ledger_rows()
        recent, old, large = (row["event_id"] for row in rows)
        for row in rows[1:]:
            seen = (NOW - timedelta(days=400)).isoformat()
            row["summary"].update(first_seen=seen, last_seen=seen)
        rows[2]["summary"]["tier"] = "large"
        unheard = identity(2200)[0]
        report = {"agency": "Example Agency", "outcome": "vegetation_fire", "verified_on": "2000-06-30"}
        unfiltered, _, _, _, _ = self.rebuild(rows, limit=3, ground_reports={old: [report]})
        with self.assertLogs(events.__name__, "WARNING"):
            current, pointer, _, _, _ = self.rebuild(
                rows, unfiltered, limit=1, scope="season-large",
                ground_reports=dict.fromkeys([recent, old, large, unheard], [report]))

        def report_path(pointer, event_id):
            node = pointer["events"]["id_index"]
            token = event_prefix(event_id)
            while node:
                shard = read_json(self.root / node)
                if "ids" in shard:
                    return shard.get("ground_reports", {}).get(event_id)
                node, token = shard["prefixes"].get(token[:2]), token[2:]
            return None

        path = report_path(pointer, recent)
        self.assertEqual(read_json(self.root / path), {
            "schema_version": 1, "event_id": recent, "reports": [report],
        })
        branches = read_json(self.root / "v" / current / "events/.index.json")
        self.assertIn(path, branches[event_prefix(recent)[:2]][2])
        self.assertIsNotNone(report_path(pointer, large))
        self.assertIsNone(report_path(pointer, old))
        self.assertIsNone(report_path(pointer, unheard))
        current, pointer, _, _, _ = self.rebuild(
            rows, current, limit=3, scope="season-large", ground_reports={recent: [report], large: [report]})
        steady, same, _, _, rendered = self.rebuild(
            rows, current, limit=3, scope="season-large", ground_reports={recent: [report], large: [report]})
        self.assertEqual((steady, same, rendered), (current, pointer, 0))
        self.assertEqual(report_path(same, recent), path)
        _, retracted, _, _, rendered = self.rebuild(
            rows, steady, limit=0, scope="season-large", ground_reports={large: [report]})
        self.assertEqual(rendered, 0)
        self.assertIsNone(report_path(retracted, recent))
        self.assertEqual(report_path(retracted, large), report_path(same, large))

    def test_stale_rollback_rebuilds_without_missing_a_deleted_event(self):
        rows = self.ledger_rows()
        stale, pointer, _, _, _ = self.rebuild(rows, limit=3)
        self.assertIsNotNone(resolve(self.root, pointer, rows[0]["event_id"]))
        rows[1]["summary"] = {**rows[1]["summary"], "tier": "large"}
        rebuilt, pointer, _, _, rendered = self.rebuild(rows[1:], stale, limit=1, floor="12")
        self.assertEqual(rendered, 1)
        self.assertIsNone(resolve(self.root, pointer, rows[0]["event_id"]))
        completed, pointer, _, _, rendered = self.rebuild(rows[1:], rebuilt, floor="12")
        self.assertEqual(rendered, 1)
        self.assertIsNone(resolve(self.root, pointer, rows[0]["event_id"]))
        path = resolve(self.root, pointer, rows[1]["event_id"])
        self.assertEqual(read_json(path)["tier"], "large")
        refs = read_json(self.root / "v" / completed / "events/.refs.json")
        self.assertEqual(refs["marker_recovery"], "12")
        self.assertEqual(self.rebuild(rows[1:], completed, floor="12")[-1], 0)

    def test_first_build_resumes_from_refs_and_preserves_steady_state(self):
        rows = self.ledger_rows()
        row_ids = [row["event_id"] for row in rows]
        previous = None
        for count in range(1, 4):
            previous, pointer, _, progress, rendered = self.rebuild(rows, previous)
            self.assertEqual((progress, rendered), ((count, 3), 1))
            self.assertEqual([resolve(self.root, pointer, event_id) is not None for event_id in row_ids],
                             [index < count for index in range(3)])
            for name in ("listing", "home"):
                items = read_json(self.root / pointer["events"][name])["items"]
                self.assertEqual([item["id"] for item in items], row_ids[:count])
        catalogue, steady, _, progress, rendered = self.rebuild(rows, previous)
        self.assertEqual((catalogue, steady, progress, rendered), (previous, pointer, (3, 3), 0))
        self.assertEqual(self.rebuild(rows, limit=3)[0], catalogue)

    def test_steady_places_leave_the_lists_and_keep_their_pages(self):
        rows = self.ledger_rows()
        rows[0]["summary"]["tier"] = "large"
        before, listed, _, _, _ = self.rebuild(rows, limit=3)
        places = SteadyPlaces(cells_near(77.115, 22.125, reach=3))
        after, pointer, _, _, rendered = self.rebuild(rows, before, limit=3, steady=places)
        self.assertEqual(rendered, 3)
        for name in ("directory", "listing", "home"):
            self.assertEqual(len(read_json(self.root / listed["events"][name])["items"]), 3)
            self.assertEqual(read_json(self.root / pointer["events"][name])["items"], [])
        for row in rows:
            self.assertEqual(read_json(resolve(self.root, pointer, row["event_id"]))["tier"], events.HEAT)
        self.assertEqual(self.rebuild(rows, after, limit=3, steady=places)[::4], (after, 0))
        # Switching the rule off restores every list.
        self.assertEqual(self.rebuild(rows, after, limit=3)[1], listed)

    def test_the_public_rule_for_large_fires_changes_every_page_in_one_update(self):
        rows = self.ledger_rows()
        ids = [row["event_id"] for row in rows]
        rows[1]["summary"]["tier"] = rows[2]["summary"]["tier"] = "large"
        before, listed, _, _, _ = self.rebuild(rows, limit=3)

        def tiers(pointer):
            pages = [read_json(resolve(self.root, pointer, event_id))["tier"] for event_id in ids]
            for name in ("directory", "listing", "home"):
                items = {row["id"]: row["tier"] for row in read_json(self.root / pointer["events"][name])["items"]}
                self.assertEqual([items[event_id] for event_id in ids], pages, name)
            return pages

        self.assertEqual(tiers(listed), ["tracked", "large", "large"])
        # Only the pages with another label are written again, also when no place is left in this update.
        after, pointer, _, _, rendered = self.rebuild(rows, before, limit=0, large={ids[0], ids[1]})
        self.assertEqual((tiers(pointer), rendered), (["large", "large", "tracked"], 2))
        self.assertEqual(resolve(self.root, pointer, ids[1]), resolve(self.root, listed, ids[1]))
        self.assertEqual(self.rebuild(rows, after, limit=3, large={ids[0], ids[1]})[::4], (after, 0))
        # Steady heat goes first.
        places = SteadyPlaces(cells_near(77.115, 22.125, reach=3))
        _, hot, _, _, _ = self.rebuild(rows, after, limit=3, large={ids[0], ids[1]}, steady=places)
        self.assertEqual(read_json(resolve(self.root, hot, ids[0]))["tier"], events.HEAT)
        # Pictures follow the size in the ledger, and never the public label.
        crops = Mock(event_limit=1, remaining=0, eligible=defaultdict(int), **{
            "due.return_value": None, "check_signature.return_value": False, "update.return_value": None})
        _, pictured, _, _, _ = self.rebuild(rows, before, limit=3, large={ids[0], ids[1]}, crops=crops)
        self.assertEqual(tiers(pictured), ["large", "large", "tracked"])
        self.assertEqual({call.args[0]["event_id"] for call in crops.due.call_args_list}, {ids[2]})
        # Going back restores the older pages and lists.
        back, pointer, _, _, rendered = self.rebuild(rows, after, limit=0)
        self.assertEqual((back, pointer, rendered), (before, listed, 2))

    def test_directory_indexes_current_tracked_and_older_large_dossiers(self):
        rows = self.ledger_rows()
        old = (NOW - timedelta(days=400)).isoformat()
        rows[1]["summary"].update(first_seen=old, last_seen=old, tier="large")
        rows[2]["summary"].update(first_seen=old, last_seen=old)
        catalogue, pointer, _, _, _ = self.rebuild(rows, limit=3)
        items = read_json(self.root / pointer["events"]["directory"])["items"]
        self.assertEqual({row["id"] for row in items}, {row["event_id"] for row in rows[:2]})
        for row in items:
            published = read_json(resolve(self.root, pointer, row["id"]))
            location = read_json(resolve(self.root, pointer, row["id"]).with_name("association.json"))["location"]
            self.assertEqual(row, {**{key: published[key] for key in row if key != "location"}, "location": location})
        refs_path = self.root / "v" / catalogue / "events/.refs.json"
        refs = read_json(refs_path)
        refs["current"] = {key: entry[:6] for key, entry in refs["current"].items()}
        refs_path.write_bytes(json_bytes(refs))
        assets_path = refs_path.with_name(".assets.json")
        assets = read_json(assets_path)
        del assets["directory"]
        assets_path.write_bytes(json_bytes(assets))
        _, rebuilt, _, _, rendered = self.rebuild(rows, catalogue, limit=0)
        self.assertEqual(rendered, 0)
        self.assertEqual(rebuilt["events"]["directory"], pointer["events"]["directory"])

    def test_policy_rebuild_keeps_carried_objects_listings_and_credits(self):
        rows = self.ledger_rows()
        row_ids = [row["event_id"] for row in rows]
        previous, original, _, _, _ = self.rebuild(rows, limit=3, context="synthetic-v1")
        old_files = [resolve(self.root, original, event_id) for event_id in row_ids]
        rows[-1] = dict(rows[-1], sequence=4, revision=2, reason="correction",
                        summary={**rows[-1]["summary"], "district_name": "New Demo District"})
        for count in range(1, 4):
            previous, pointer, sources, progress, rendered = self.rebuild(rows, previous, context="synthetic-v2")
            self.assertEqual((progress, rendered), ((count, 3), 1))
            self.assertEqual("glo90" in sources, count < 3)
            for index, event_id in enumerate(row_ids):
                path = resolve(self.root, pointer, event_id)
                expected = "synthetic-v2" if index < count else "synthetic-v1"
                self.assertEqual(read_json(path)["dossier"]["context"]["sampling_version"], expected)
                self.assertEqual(path == old_files[index], index >= count)
            for name in ("listing", "home"):
                items = read_json(self.root / pointer["events"][name])["items"]
                self.assertEqual([item["id"] for item in items], row_ids)
                self.assertEqual(items[-1]["district_name"], "New Demo District" if count == 3 else "Demo District")
        self.assertEqual(self.rebuild(rows, previous, context="synthetic-v2")[-1], 0)

    def test_scoped_out_event_does_not_take_a_slot_again(self):
        rows = self.ledger_rows()[:2]
        rows[0]["footprint_key"] = "outside"
        first, _, _, progress, rendered = self.rebuild(rows)
        self.assertEqual((progress, rendered), ((0, 1), 0))
        second, pointer, _, progress, rendered = self.rebuild(rows, first)
        self.assertEqual((progress, rendered), ((1, 1), 1))
        self.assertIsNone(resolve(self.root, pointer, rows[0]["event_id"]))
        self.assertEqual(self.rebuild(rows, second)[0], second)

    @patch.object(events, "MIN_REBUILD_PAGE", 1)
    def test_narrowing_keeps_render_tokens_and_resumes_the_legacy_cursor(self):
        rows = sorted(self.ledger_rows(), key=lambda row: row["event_id"])
        rows.append(dict(rows[-1], event_id="IN-2027-" + "A" * 26, sequence=4))
        old, large, current, unvisited = [row["event_id"] for row in rows]
        for row, days in zip(rows, (150, 150, 15, 150)):
            stamp = (NOW - timedelta(days=days)).isoformat()
            row["summary"] = summary(first_seen=stamp, last_seen=stamp)
        rows[1]["summary"]["tier"] = "large"
        legacy, original, _, _, rendered = self.rebuild(rows, limit=3)
        self.assertEqual(rendered, 3)
        refs = self.root / "v" / legacy / "events/.refs.json"
        self.assertEqual(read_json(refs)["rebuild"], current)
        first, pointer, _, progress, rendered = self.rebuild(rows, legacy, scope="season-large")
        self.assertEqual((progress, rendered, self.context_ids), ((2, 2), 0, []))
        adopted = read_json(self.root / "v" / first / "events/.refs.json")
        self.assertEqual(adopted["policy"], read_json(refs)["policy"])
        self.assertNotIn("rebuild", adopted)
        self.assertIsNone(resolve(self.root, pointer, old))
        self.assertIsNone(resolve(self.root, pointer, unvisited))
        for event_id in (large, current):
            self.assertEqual(resolve(self.root, pointer, event_id), resolve(self.root, original, event_id))
        self.assertTrue(resolve(self.root, original, old).is_file())
        _, pointer, _, _, rendered = self.rebuild(rows, first, limit=4)
        self.assertEqual(rendered, 2)
        self.assertTrue(all(resolve(self.root, pointer, row["event_id"]) for row in rows))

        for scope, expected_pages, expected_renders in (("all", 4, (3, 1)), ("season-large", 2, (2, 0))):
            built, _, _, _, first_renders = self.rebuild(rows, limit=3, scope=scope)
            _, _, _, (pages, _), second_renders = self.rebuild(rows, built, limit=3, scope=scope)
            self.assertEqual((pages, (first_renders, second_renders)), (expected_pages, expected_renders))

    def test_rollover_bounds_retirements_and_skips_dirty_old_events(self):
        rows = sorted(self.ledger_rows(), key=lambda row: row["event_id"])
        boundary = datetime(2026, 10, 31, 18, 30, tzinfo=UTC)
        stamp = (boundary - timedelta(hours=1)).isoformat()
        for row in rows:
            row["summary"] = summary(first_seen=stamp, last_seen=stamp)
        rows[-1]["summary"]["tier"] = "large"
        prior, old, _, _, rendered = self.rebuild(rows, limit=3, context="synthetic-v1",
                                                  cutoff=boundary - timedelta(minutes=1), scope="season-large")
        self.assertEqual(rendered, 3)
        small = [row["event_id"] for row in rows[:2]]
        large = rows[-1]["event_id"]
        for count in (1, 0):
            prior, pointer, _, _, rendered = self.rebuild(rows, prior, context="synthetic-v1", dirty=small[:1],
                                                          context_dirty=small[1:], cutoff=boundary, scope="season-large")
            self.assertEqual((rendered, self.context_ids), (0, []))
            self.assertFalse(any(call.args[0] in (inputs.CANDIDATE_ROWS, inputs.TOKEN_ROWS, inputs.RENDER_SUMMARIES)
                                 for call in self.db.execute.call_args_list))
            self.assertEqual(sum(resolve(self.root, pointer, event_id) is not None for event_id in small), count)
            for name in ("listing", "home"):
                self.assertEqual([item["id"] for item in read_json(self.root / pointer["events"][name])["items"]], [large])
            self.assertEqual(resolve(self.root, pointer, large), resolve(self.root, old, large))

        rows[0] = dict(rows[0], revision=2, sequence=4, summary={**rows[0]["summary"], "tier": "large"})
        _, pointer, _, _, rendered = self.rebuild(rows, prior, context="synthetic-v1", dirty=small,
                                                   cutoff=boundary, scope="season-large")
        self.assertEqual((rendered, self.context_ids), (1, small[:1]))
        self.assertEqual(read_json(resolve(self.root, pointer, small[0]))["tier"], "large")

    def test_merge_waits_for_the_survivor_and_a_render_slot(self):
        newer, target, predecessor = self.ledger_rows()
        old_id = predecessor["event_id"]
        previous, pointer, _, _, _ = self.rebuild([predecessor])
        old_page = resolve(self.root, pointer, old_id)
        merged = dict(predecessor, revision=2, sequence=4, merged_into=target["event_id"],
                      alias_footprint="inside", summary={"lineage_state": "merged"})
        for _ in range(2):
            previous, pointer, _, _, rendered = self.rebuild(
                [newer, target, merged], previous, dirty=[row["event_id"] for row in (newer, target, merged)])
            self.assertEqual(rendered, 1)
            self.assertEqual(resolve(self.root, pointer, old_id), old_page)
        _, pointer, _, progress, rendered = self.rebuild(
            [newer, target, merged], previous, dirty=[old_id])
        self.assertEqual((progress, rendered), ((3, 3), 0))
        self.assertEqual(read_json(resolve(self.root, pointer, old_id))["survivor"], target["event_id"])

    def test_idle_aging_and_single_change_match_full_scan(self):
        rows = self.ledger_rows()
        first, _, _, _, _ = self.rebuild(rows, limit=3)
        aged = NOW + timedelta(days=7)
        idle, pointer, _, _, rendered = self.rebuild(rows, first, cutoff=aged)
        self.assertFalse(read_json(self.root / pointer["events"]["listing"])["items"])
        self.assertEqual(rendered, 0)
        self.assertFalse(any(call.args[0] in (inputs.CANDIDATE_ROWS, inputs.TOKEN_ROWS, inputs.RENDER_SUMMARIES)
                             for call in self.db.execute.call_args_list))
        rows[0] = dict(rows[0], revision=2, sequence=4, summary=summary(last_seen=NOW.isoformat()))
        event_id = rows[0]["event_id"]
        changed, _, _, _, rendered = self.rebuild(rows, idle, dirty=[event_id])
        hydrated = [call.args[1][0] for call in self.db.execute.call_args_list if call.args[0] == inputs.CANDIDATE_ROWS]
        self.assertEqual((rendered, hydrated), (1, [[event_id]]))
        self.assertEqual(self.rebuild(rows, limit=3, full_scan=True)[0], changed)

    @patch.object(events, "MIN_REBUILD_PAGE", 1)
    def test_keyset_policy_rebuild_and_new_change_behind_the_cursor(self):
        rows = sorted(self.ledger_rows(), key=lambda row: row["event_id"])
        for row in rows:
            row["summary"]["last_seen"] = (NOW - timedelta(days=8)).isoformat()
        first, _, _, _, _ = self.rebuild(rows, limit=3)
        current, _, _, _, rendered = self.rebuild(rows, first, context="synthetic-v1")
        refs = lambda key: read_json(self.root / "v" / key / "events/.refs.json")
        self.assertEqual((refs(current)["rebuild"], rendered), (rows[0]["event_id"], 1))
        self.assertNotIn("deferred_sequence", refs(current))
        rows[0] = dict(rows[0], revision=2, sequence=4)
        current, _, _, _, rendered = self.rebuild(rows, current, context="synthetic-v1", dirty=[rows[0]["event_id"]])
        self.assertEqual((refs(current)["rebuild"], rendered), (rows[1]["event_id"], 1))
        reads = [call.args[1][0] for call in self.db.execute.call_args_list if call.args[0] == inputs.CANDIDATE_ROWS]
        self.assertEqual(reads, [[rows[0]["event_id"], rows[1]["event_id"]]])
        current, _, _, _, rendered = self.rebuild(rows, current, limit=2, context="synthetic-v1")
        self.assertNotIn("rebuild", refs(current))
        self.assertEqual(rendered, 2)
        self.assertEqual(self.rebuild(rows, limit=3, context="synthetic-v1", full_scan=True)[0], current)

    @patch.object(events, "MIN_REBUILD_PAGE", 1)
    def test_newest_public_event_can_precede_earlier_archive_keys(self):
        rows = sorted(self.ledger_rows(), key=lambda row: row["event_id"])
        for row in rows[:2]:
            row["summary"]["last_seen"] = (NOW - timedelta(days=8)).isoformat()
        _, pointer, _, _, rendered = self.rebuild(rows)
        self.assertEqual(rendered, 1)
        listing = read_json(self.root / pointer["events"]["listing"])["items"]
        self.assertEqual([item["id"] for item in listing], [rows[-1]["event_id"]])
        self.assertEqual(listing[0]["viirs_count"], rows[-1]["summary"]["viirs_count"])

    def test_failed_batch_flush_leaves_no_promoted_objects(self):
        rows = self.ledger_rows()
        with patch.object(events, "sync_batch", side_effect=OSError("synthetic sync failure")):
            with self.assertRaisesRegex(OSError, "synthetic sync failure"):
                self.rebuild(rows)
        self.assertEqual(list((self.root / "v").iterdir()), [])


class EventPublicationUnitTests(unittest.TestCase):
    def test_expired_objects_read_each_catalogue_once(self):
        with tempfile.TemporaryDirectory() as folder:
            versions = Path(folder)
            names = {key: hashlib.sha256(key.encode()).hexdigest() for key in ("one", "two", "kept", "old")}
            for key in ("one", "two"):
                (versions / names[key] / "events").mkdir(parents=True)
                (versions / names[key] / "events/.refs.json").write_text(json.dumps({"ids": [names["kept"]]}))
            for key in ("kept", "old"):
                (versions / names[key] / "events").mkdir(parents=True)
            reads = []
            original = events.read_json

            def counted(path):
                reads.append(path.parent.parent.name)
                return original(path)

            with patch.object(events, "read_json", counted):
                for _ in range(3):
                    expired = events.expired_event_objects(versions, [names["one"], names["two"]])
                    self.assertEqual([path.name for path in expired], [names["old"]])
                self.assertEqual(sorted(reads), sorted([names["one"], names["two"]]))
                # A catalogue that is no longer retained is forgotten.
                events.expired_event_objects(versions, [names["two"]])
                self.assertNotIn(versions / names["one"], events._catalogue_ids)
                self.assertIn(versions / names["two"], events._catalogue_ids)
            events.expired_event_objects(versions, [])

    def test_imagery_url_uses_padded_snapshot_extent_and_utc_days(self):
        bounds = (77.11234, 22.14567, 77.51234, 22.17567)
        imagery = imagery_snapshots(bounds, "2025-01-01T00:10:00+05:30", "2025-01-01T23:55:00Z")
        self.assertEqual([imagery[period]["date"] for period in ("before", "after")], ["2024-12-30", "2025-01-02"])
        for period in ("before", "after"):
            shots = imagery[period]["snapshots"]
            self.assertEqual([shot["layer"] for shot in shots], [
                "VIIRS_NOAA20_CorrectedReflectance_TrueColor", "MODIS_Aqua_CorrectedReflectance_TrueColor",
                "VIIRS_NOAA20_CorrectedReflectance_BandsM11-I2-I1",
            ])
            for shot in shots:
                url = urlparse(shot["url"])
                self.assertEqual((url.scheme, url.netloc, url.path),
                                 ("https", "wvs.earthdata.nasa.gov", "/api/v1/snapshot"))
                self.assertEqual(parse_qs(url.query), {
                    "REQUEST": ["GetSnapshot"], "TIME": [imagery[period]["date"]],
                    "BBOX": ["22.125,77.052,22.196,77.573"], "CRS": ["EPSG:4326"],
                    "FORMAT": ["image/png"], "WIDTH": ["480"], "HEIGHT": ["71"], "LAYERS": [shot["layer"]],
                })

    def test_imagery_frame_rejects_bad_bounds_and_limits_dimensions(self):
        for bounds in ((78, 22, 78, 23), (78, 22, 79, 91), (-179, 22, 179, 23),
                       (float("nan"), 22, 79, 23)):
            self.assertIsNone(snapshot_frame(bounds))
        self.assertEqual(snapshot_frame((179.99, 89.98, 180, 90)), ("89.960,179.970,90.000,180.000", 1, 480))
        self.assertEqual(snapshot_frame((76.12, 22.12, 76.13, 22.23))[2], 480)

    def test_imagery_uses_available_historical_layers(self):
        bounds = (76, 22, 77, 23)
        earlier = imagery_snapshots(bounds, "2018-01-04T00:00:00Z", "2018-01-05T08:00:00Z")
        for period in ("before", "after"):
            self.assertTrue(earlier[period]["snapshots"][0]["layer"].startswith("VIIRS_SNPP_"))
        modis_only = imagery_snapshots(bounds, "2013-06-08T00:00:00Z", "2013-06-09T08:00:00Z")
        self.assertEqual([row["layer"] for row in modis_only["before"]["snapshots"]],
                         ["MODIS_Aqua_CorrectedReflectance_TrueColor"])
        self.assertIsNone(imagery_snapshots(bounds, "2001-01-01T00:00:00Z", "2001-01-01T00:00:00Z"))

    def test_imagery_eligibility_uses_public_footprint_and_viirs_passes(self):
        private = box(71, 21, 72.03, 21.02)
        public = private.intersection(MASK)
        row = {"history": []}
        core = summary(tier="large")
        sources = set()
        detail = event_detail(core, row, private, public, MASK, STRtree([]), None, None, sources, set(), 2026)
        shot = detail["imagery"]["before"]["snapshots"][0]
        self.assertEqual(parse_qs(urlparse(shot["url"]).query)["BBOX"], ["20.980,71.980,21.040,72.050"])
        self.assertIn("nasa_gibs", sources)
        for footprint, passes in ((box(72, 21, 72.005, 21.005), 2), (public, 1)):
            core["pass_count_by_sensor"]["VIIRS"] = passes
            sources = set()
            detail = event_detail(core, row, private, footprint, MASK, STRtree([]), None, None, sources, set(), 2026)
            self.assertNotIn("imagery", detail)
            self.assertNotIn("nasa_gibs", sources)

    def test_dossier_products_have_typed_fields_and_caps(self):
        earlier, later = (STAMP - timedelta(days=1)).isoformat(), STAMP.isoformat()
        sample = dict(observed_at=later, max_mw=42, median_mw=31.5, sum_mw=88, valid_count=4,
                      missing_count=1, pass_key=PRIVATE_TOKEN)
        by_sensor = [dict(instrument=instrument, satellite=satellite, source=source, product=product,
                          sum_method=method, passes=[sample], private=PRIVATE_TOKEN)
                     for instrument, satellite, source, product, method in (
                         ("VIIRS", "NOAA-20", "noaa_nodd", "VIIRS_NOAA20_EFIRE", "observed_pixel_sum"),
                         ("MODIS", "Terra", "firms", "MODIS_NRT", None),
                         ("private", "Terra", "firms", "MODIS_NRT", "observed_pixel_sum"),
                     )]
        step = dict(from_at=earlier, to_at=later, sector="NE", bearing_start_deg=18, bearing_end_deg=68,
                    apparent_rate_min_km_per_day=1.5, apparent_rate_max_km_per_day=2.5, private=PRIVATE_TOKEN)
        raw = dict(frp_by_sensor=[dict(by_sensor[0], passes=[sample] * (MAX_FRP_ROWS + 2))],
                   progression={"steps": [step] * (MAX_STEPS + 2)},
                   coverage=dict(delivered_no_detection=3, missed_or_not_delivered=1, cloud="clear", private=PRIVATE_TOKEN))
        output = products_detail(raw, "large")
        self.assertNotIn(PRIVATE_TOKEN, str(output))
        self.assertEqual(output["coverage"]["cloud"], "unknown")
        self.assertEqual(output["coverage"]["not_seen"], "Not seen in 3 expected passes · cloud unknown")
        self.assertEqual(output["coverage"]["no_data"], "No data received for 1 pass")
        self.assertNotIn("not_seen_passes", output["coverage"])
        raw["coverage"]["not_seen_passes"] = [["2026-01-02T07:58Z", "NOAA-20"], ["yesterday", "NOAA-20"],
                                              ["2026-01-02T08:40Z", "<b>"]]
        self.assertEqual(products_detail(raw, "large")["coverage"]["not_seen_passes"],
                         [["2026-01-02T07:58:00Z", "NOAA-20"]])
        self.assertEqual(len(output["frp"]["rows"]), MAX_FRP_ROWS)
        self.assertTrue(output["frp"]["partial"])
        self.assertEqual(output["frp"]["rows"][0]["sum_mw"], 88)
        self.assertEqual(len(output["progression"]["steps"]), MAX_STEPS)
        self.assertEqual(output["progression"]["steps"][0]["distance_km"], [1.5, 2.5])
        raw["frp_by_sensor"] = by_sensor
        raw["progression"] = {"reason": "too_few_passes", "steps": [step]}
        output = products_detail(raw, "large")
        self.assertEqual([row["instrument"] for row in output["frp"]["rows"]], ["VIIRS", "MODIS"])
        self.assertNotIn("sum_mw", output["frp"]["rows"][1])
        self.assertEqual(output["progression"], {"reason": "too_few_passes"})
        self.assertEqual(products_detail(dict(frp_by_sensor=[], progression={}, coverage={}), "sighting"), {})

    def test_pass_geometry_stays_in_budget_and_in_scope(self):
        polygon = Point(78, 23).buffer(.1, quad_segs=100)
        rows = [(STAMP.isoformat(), "NOAA-21", 30, polygon.wkb_hex)] * MAX_PASSES
        result = pass_series(rows, MAX_PASSES + 1, MASK, STRtree([]))
        self.assertTrue(result["partial"])
        self.assertEqual(len(result["rows"]), MAX_PASSES)
        self.assertLessEqual(sum(len(json_bytes(r["outline"])) for r in result["rows"] if "outline" in r), PASS_BYTES)
        self.assertEqual(pass_series(rows, MAX_PASSES, MASK, STRtree([polygon]))["rows"], [])

    def test_summary_cap_preserves_recent_geometry_and_pass_times(self):
        geometry = json.loads(outline(box(77, 22, 77.01, 22.01))[0])
        older = (STAMP - timedelta(days=1)).isoformat()
        recent = STAMP.isoformat()
        core = {"dossier": {"passes": {"rows": [
            {"observed_at": older, "outline": geometry},
            {"observed_at": recent, "outline": geometry},
        ], "partial": False}}}
        with patch("publication_events.SUMMARY_BYTES", len(json_bytes(core)) - 25):
            rows = json.loads(bounded_summary(core))["dossier"]["passes"]
        self.assertTrue(rows["partial"])
        self.assertEqual(rows["rows"], [{"observed_at": older}, {"observed_at": recent, "outline": geometry}])

    def test_footprint_context_preserves_weighted_shares_and_wraparound_aspect(self):
        first = dict(elevation_min_m=410, elevation_max_m=600, slope_mean_deg=3.5, slope_max_deg=24.1,
                     aspect_deg=355, land_cover_shares={"10": .9, "unmapped": .1, PRIVATE_TOKEN: 1}, area=100)
        second = dict(first, aspect_deg=12, elevation_max_m=650, land_cover_shares={"20": 1}, area=200)
        context = footprint_context([first, second], "synthetic-v1")
        self.assertEqual(context["terrain"], {"elevation_m": [410, 650], "slope_deg": [3.5, 24.1],
                                              "aspect_deg": [355, 17]})
        self.assertEqual(context["land_cover_shares"]["10"], .3)
        self.assertEqual(context["land_cover_shares"]["20"], .666667)
        self.assertEqual(len(context["land_cover_shares"]), 12)
        self.assertNotIn(PRIVATE_TOKEN, str(context))

    def test_only_the_lowest_complete_settlement_band_is_public(self):
        first = dict(sampled=True, settlement_band=3, area=100, elevation_min_m=None, elevation_max_m=None,
                     slope_mean_deg=None, slope_max_deg=None, aspect_deg=None, land_cover_shares=None)
        second = dict(first, settlement_band=1)
        context = event_context([first, second], "synthetic-v2", True)
        self.assertEqual(context, {"sampling_version": "synthetic-v2", "sampled_footprints": 2,
                                   "settlement_band": "1_to_2_km"})
        self.assertNotIn("settlement_band", event_context([first, second], "synthetic-v2", False))
        for incomplete in (dict(second, settlement_band=None), dict(second, sampled=False, settlement_band=None)):
            self.assertNotIn("settlement_band", event_context([first, incomplete], "synthetic-v2", True))

    def test_typed_allowlist_and_null_frp(self):
        core = event_core(dict(event_id=identity(1)[0], revision=1, reason="initial", parameter_version=VERSION,
                               summary=summary(state_name={"text": PRIVATE_TOKEN})))
        self.assertIsNone(core["state_name"])
        self.assertNotIn(PRIVATE_TOKEN, str(core))
        self.assertEqual(core["district_lgd_code"], 9101)
        self.assertEqual(core["tree_cover_share"], 0.5)
        self.assertEqual(core["pass_count_by_sensor"], {"VIIRS": 2, "MODIS": 1, "SLSTR": 1})
        self.assertEqual([core["frp_by_sensor"][sensor][0]["peak_pass_mw"] for sensor in ("VIIRS", "MODIS", "SLSTR")],
                         [8, 23, None])

    def test_outline_simplifies_and_preserves_a_hole(self):
        shell = Point(78.12345678, 23.87654321).buffer(0.015, quad_segs=450)
        hole = Point(78.12345678, 23.87654321).buffer(0.003, quad_segs=100)
        data, partial = outline(Polygon(shell.exterior, [hole.exterior]))
        raw = json.loads(data)
        result = shape(raw)
        self.assertFalse(partial)
        self.assertTrue(result.is_valid)
        self.assertEqual(len(result.interiors), 1)
        self.assertLess(len(result.exterior.coords), len(shell.exterior.coords) // 3)
        for ring in raw["coordinates"]:
            self.assertTrue(all(value == round(value, 5) for point in ring for value in point))
        self.assertLessEqual(len(data), OUTLINE_BYTES)

    def test_overfull_prefix_splits_within_lookup_budget(self):
        entries = {}
        for number in range(400):
            key = hashlib.sha256(str(number).encode()).hexdigest()
            token = base64.b32encode(bytes.fromhex("abcd" + key[:28])).decode().rstrip("=")
            event_id = f"IN-2026-{token}"
            self.assertTrue(ID.fullmatch(event_id))
            entries[event_id] = key
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prefix = "v/synthetic/events/id/"
            weather_id = next(iter(entries))
            for name, data in id_shards(entries, {weather_id}):
                path = root / "v/synthetic/events" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            self.assertEqual(read_json(root / prefix / "ab.json"), {"split": True})
            self.assertEqual(read_json(root / prefix / "abcd.json"), {"split": True})
            self.assertEqual(read_json(root / prefix / f"{event_prefix(weather_id)[:6]}.json")["weather"], [weather_id])
            for event_id, key in entries.items():
                self.assertEqual(resolve(root, {"events": {"id_index": prefix}}, event_id).parts[-4], key)
                token = event_prefix(event_id)
                loaded = sum(len(gzip.compress((root / prefix / f"{token[:i]}.json").read_bytes(), mtime=0))
                             for i in (2, 4, 6))
                self.assertLessEqual(loaded, 8_000)


def seed_events(db):
    polygon = box(77.115432109, 22.123456789, 77.125432109, 22.133456789)
    db.execute("""
        INSERT INTO fire_event_footprints VALUES (%s, ST_Multi(ST_GeomFromText(%s, 4326)))
    """, ("1" * 64, polygon.wkt))
    ids, keys = zip(*(identity(number) for number in range(2_005)))
    db.execute("""
        INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
        SELECT id, %s, key, 1 FROM unnest(%s::text[], %s::text[]) AS fixture(id, key)
    """, (VERSION, list(ids), list(keys)))
    db.execute("""
        INSERT INTO fire_event_revisions
            (event_id, revision, summary, footprint_key, changed_fields, reason, input_watermark)
        SELECT id, 1, CASE n
            WHEN 1 THEN %s WHEN 2 THEN %s WHEN 3 THEN %s WHEN 4 THEN %s WHEN 5 THEN %s ELSE %s
        END, %s, ARRAY['initial'], 'initial', %s
        FROM unnest(%s::text[]) WITH ORDINALITY AS fixture(id, n)
    """, (Jsonb(summary(tree_cover_count=2, public_eligible=True)),
          Jsonb(summary(stationary_heat=True)), Jsonb(summary(tier="persistent_stationary_heat",
                                                             stationary_heat=True, pass_count_by_sensor={"VIIRS": 12})),
          Jsonb(summary(tier="sighting", last_seen=(STAMP + timedelta(hours=1)).isoformat())),
          Jsonb(summary(last_seen=(STAMP - timedelta(days=10)).isoformat(),
                                                        first_seen=(STAMP - timedelta(days=10)).isoformat())),
          Jsonb(summary()), "1" * 64, Jsonb({"private": PRIVATE_TOKEN}), list(ids)))
    # A confirmed cell overlapping an otherwise publishable event is caught
    # even when the ledger predates the fixed-heat review.
    db.execute("""
        INSERT INTO fire_event_footprints
        VALUES (%s, ST_Multi(ST_MakeEnvelope(76.99, 22.99, 77.01, 23.01, 4326)))
    """, ("2" * 64,))
    db.execute("UPDATE fire_event_revisions SET footprint_key = %s WHERE event_id = %s", ("2" * 64, ids[5]))
    return ids


def confirm_heat_site(db):
    db.execute("""
        INSERT INTO fixed_heat_sites (grid_x, grid_y, geom, reference_version, share_method_version,
                                     detector_version, evidence, review_status)
        SELECT cell[1], cell[2], geom, 'india-v1', 'test-method', 'synthetic', '{}', 'confirmed'
        FROM (SELECT geom, fixed_heat_cell(geom) AS cell
              FROM (SELECT ST_SetSRID(ST_Point(77, 23), 4326) AS geom) p) q
    """)


def merge(db, old, target):
    with db.transaction():
        db.execute("""
            INSERT INTO fire_event_revisions (event_id, revision, summary, changed_fields, reason, input_watermark)
            VALUES (%s, 2, '{"lineage_state":"merged"}', ARRAY['lineage'], 'merge', '{}')
        """, (old,))
        db.execute("UPDATE fire_events SET merged_into = %s, current_revision = 2 WHERE event_id = %s", (target, old))


def seed_dossier_inputs(db, event_id):
    db.execute("""
        INSERT INTO fire_event_products VALUES (%s, 1, %s, '{}', '[]', %s)
    """, (event_id, "a" * 64, Jsonb({"delivered_no_detection": 3, "missed_or_not_delivered": 1})))
    db.execute("""
        INSERT INTO fire_event_pass_metrics
            (event_id, revision, pass_key, observed_at, satellite, viirs_count, footprint_methods, footprint)
        SELECT %s, 1, n::text, %s::timestamptz + n * interval '1 hour', 'NOAA-21', 3, ARRAY['synthetic'],
               ST_Multi(ST_MakeEnvelope(77.115, 22.124, 77.123, 22.131, 4326))
        FROM generate_series(0, 1) n
    """, (event_id, STAMP))
    db.execute("SELECT ensure_detection_partition(%s)", (STAMP.date(),))
    member = base.insert(db, "dossier-synthetic", STAMP, 77.119, 22.127, 75)
    db.execute("""
        UPDATE detection_enrichment
        SET generated_footprint = ST_Multi(ST_MakeEnvelope(77.115, 22.124, 77.123, 22.131, 4326)),
            footprint_version = 'synthetic', footprint_method = 'synthetic'
        WHERE (detection_id, observed_at) = (%s, %s)
    """, (member, STAMP))
    db.execute("""
        INSERT INTO fire_event_members VALUES (%s, %s, %s, %s, %s, %s)
    """, (VERSION, member, STAMP, member, STAMP, event_id))


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class EventPublicationIntegrationTests(unittest.TestCase):
    def test_snapshot_watermark_catches_a_late_commit(self):
        earlier_id, later_id = (identity(n)[0] for n in (3100, 3101))
        insert = "INSERT INTO fire_event_publication_changes VALUES (%s, pg_current_xact_id())"
        with database() as reader, database() as earlier, database() as later:
            try:
                with reader.transaction():
                    reader.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                    _, initial, _ = inputs.read_changes(reader, None, None)
                with earlier.transaction():
                    earlier.execute(insert, (earlier_id,))
                    later.execute(insert, (later_id,))
                    with reader.transaction():
                        reader.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                        dirty, checkpoint, _ = inputs.read_changes(reader, initial, None)
                        self.assertEqual(dirty & {earlier_id, later_id}, {later_id})
                with reader.transaction():
                    reader.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                    dirty, final, _ = inputs.read_changes(reader, checkpoint, None)
                    self.assertEqual(dirty & {earlier_id, later_id}, {earlier_id})
                self.assertFalse(inputs.read_changes(reader, final, None)[0] & {earlier_id, later_id})
            finally:
                later.execute("DELETE FROM fire_event_publication_changes WHERE event_id = ANY(%s)",
                              ([earlier_id, later_id],))

    def test_marker_pruning_protects_retained_roots_and_late_writers(self):
        def snapshot(root, suffix, watermark):
            version = NOW.strftime("%Y%m%dT%H%M%SZ") + "-" + suffix * 20
            path = root / "v" / version
            (path / "events").mkdir(parents=True)
            publisher.write_json(path / ".state.json", {"event_catalogue": version})
            publisher.write_json(path / "events/.refs.json", {"watermark": watermark})
            publisher.write_json(root / "latest.json", {"version": version})
            return path

        with (database() as reader, database() as early, database() as writer,
              tempfile.TemporaryDirectory() as storage):
            insert = "INSERT INTO fire_event_publication_changes VALUES (%s, pg_current_xact_id())"
            root, second = (Path(storage) / name for name in ("current", "secondary"))
            try:
                with writer.transaction():
                    writer.execute("""
                        INSERT INTO fire_event_publication_changes
                        SELECT 'prune-fixture-' || n, '10'::xid8 FROM generate_series(1, 10002) n
                    """)
                    writer.execute("""
                        INSERT INTO fire_context_publication_changes
                        SELECT -n, %s, 'prune-fixture', '10'::xid8 FROM generate_series(1, 10002) n
                    """, (STAMP,))
                old = ["10", []]
                rollback = snapshot(root, "a", old)
                snapshot(second, "b", old)

                with reader.transaction(force_rollback=True):
                    with early.transaction():
                        early.execute("""
                            UPDATE fire_event_publication_changes SET writer = pg_current_xact_id()
                            WHERE event_id = 'prune-fixture-1'
                        """)
                        early.execute(insert, ("prune-fixture-late",))
                        writer.execute(insert, ("prune-fixture-new",))
                        _, checkpoint, _ = inputs.read_changes(reader, old, None)
                        self.assertTrue(checkpoint[1])
                        snapshot(root, "c", checkpoint)
                        self.assertEqual(publisher.marker_retention_bound(root), int(old[0]))
                        # Even with the local rollback expired, the other directory pins the range.
                        (rollback / ".state.json").unlink()
                        publisher.prune_markers(reader, [root, second])
                        for name, field, pattern in (("event", "event_id", "prune-fixture-%"),
                                                     ("context", "reference_version", "prune-fixture")):
                            count = reader.execute(
                                f"SELECT count(*) AS n FROM fire_{name}_publication_changes WHERE {field} LIKE %s",
                                (pattern,),
                            ).fetchone()["n"]
                            self.assertEqual(count, 10_002 if name == "context" else 10_003)

                        # Cover a concurrent insert even if every saved watermark is newer.
                        counts = reader.execute("""
                            SELECT * FROM prune_fire_publication_markers(%s::text::xid8)
                        """, (checkpoint[0],)).fetchone()
                        self.assertEqual(counts, {"event_rows": 10_000, "context_rows": 10_000})
                        self.assertEqual(publisher.marker_retention_bound(root), inputs.oldest_writer(checkpoint))

                    dirty, final, recovery = inputs.read_changes(reader, checkpoint, None)
                    self.assertIsNone(recovery)
                    self.assertEqual(dirty & {"prune-fixture-1", "prune-fixture-late", "prune-fixture-new"},
                                     {"prune-fixture-1", "prune-fixture-late"})
                    self.assertGreater(int(final[0]), int(old[0]))
                    self.assertIsNotNone(inputs.read_changes(reader, old, None)[2])
            finally:
                writer.execute("DELETE FROM fire_event_publication_changes WHERE event_id LIKE 'prune-fixture-%'")
                writer.execute("DELETE FROM fire_context_publication_changes WHERE reference_version = 'prune-fixture'")

    def test_static_catalogue_recovery_and_sizes(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            threshold(db, "event-publication-test")
            if not db.execute("SELECT to_regnamespace('ref_admin') AS ref").fetchone()["ref"]:
                db.execute(Path("/admin.sql").read_text())
            synthetic_admin_version(db, "synthetic-event-admin", "Demo District")
            role, enrichment = (f"test_{job}_{uuid4().hex}" for job in ("publisher", "enrichment"))
            for name in (role, enrichment):
                db.execute(SQL("CREATE ROLE {}").format(Identifier(name)))
                self.addCleanup(base.PublicationIntegration.drop_admin_test_role, name)
            for name in ("admin-runtime-grants", "event-publisher-grants"):
                db.execute(Path(f"/{name}.sql").read_text().replace("fimra_public_publisher", role)
                           .replace("fimra_public_enrichment", enrichment))
            with database_role(db, role):
                self.assertFalse(db.execute("SELECT has_column_privilege('ref_admin.units', 'geom', 'SELECT') AS allowed")
                                 .fetchone()["allowed"])

            def run(cutoff=NOW, *, output=root, **options):
                with database_role(db, role):
                    return publish(db, output, cutoff, MASK, POLICY, keep=2, day_count=1, month_count=1, **options)

            def pointer():
                return read_json(root / "events/latest.json")

            def core(checkpoint, event_id):
                return read_json(resolve(root, checkpoint, event_id))

            def sizes(checkpoint):
                index = root / checkpoint["events"]["id_index"]
                shards = {index}
                pending = [index]
                while pending:
                    node = read_json(pending.pop())
                    for path in node.get("prefixes", {}).values():
                        shard = root / path
                        if shard not in shards:
                            shards.add(shard)
                            pending.append(shard)
                parts = {
                    "pointer": [root / "events/latest.json"],
                    "home": [root / checkpoint["events"]["home"]],
                    "listing": [root / checkpoint["events"]["listing"]],
                    "shards": list(shards),
                    "summaries": list((root / "v").glob("*/events/IN-*/summary.json")),
                    "outlines": list((root / "v").glob("*/events/IN-*/outline.geojson")),
                }
                for label, files in parts.items():
                    raw = [file.read_bytes() for file in files]
                    wire = [len(gzip.compress(data, compresslevel=5, mtime=0)) for data in raw]
                    print(f"events {label}: {len(files)} files, {sum(map(len, raw))}/{sum(wire)} B total raw/gzip, "
                          f"{max(map(len, raw))}/{max(wire)} B max raw/gzip")
                self.assertLessEqual(parts["home"][0].stat().st_size, HOME_BYTES)
                self.assertLessEqual(parts["listing"][0].stat().st_size, LISTING_BYTES)
                self.assertLessEqual(len(gzip.compress(parts["pointer"][0].read_bytes(), mtime=0)), 6_000)

            confirm_heat_site(db)
            baseline = run()
            original = (root / "latest.json").read_bytes()
            original_files = {file.relative_to(root): sha256(file)
                              for file in (root / "v" / baseline).rglob("*") if file.is_file()}
            with db.transaction():
                ids = seed_events(db)
                db.execute("""
                    UPDATE fire_event_revisions SET summary = summary || '{"tier":"large"}'::jsonb
                    WHERE event_id = %s
                """, (ids[-1],))
                slots = [(STAMP + timedelta(minutes=15 * slot)).isoformat() for slot in range(MAX_METEOSAT_ROWS + 2)]
                series = {"slot_minutes": 15, "pixel_count": len(slots), "first_detected_at": slots[0],
                          "last_detected_at": slots[-1], "rows": [
                              {"observed_at": slot, "pixel_count": 1, "sum_mw": 12, "missing_frp_count": 0}
                              for slot in slots
                          ]}
                db.execute("""
                    INSERT INTO fire_event_products
                        (event_id, revision, input_digest, progression, frp_by_sensor, coverage, meteosat)
                    SELECT id, 1, %s, '{}', '[]', '{}', %s FROM unnest(%s::text[]) AS fixture(id)
                """, ("b" * 64, Jsonb(series), list(ids[-2:])))
            self.assertEqual(run(publish_events=False), baseline)
            self.assertEqual((root / "latest.json").read_bytes(), original)
            self.assertTrue(all(sha256(root / file) == checksum for file, checksum in original_files.items()))
            self.assertFalse((root / "events/latest.json").exists())
            self.assertNotIn("fire_events", read_json(base.asset(root / "v" / baseline, "rights.json"))["datasets"])

            with tempfile.TemporaryDirectory() as partial_dir:
                partial_root = Path(partial_dir)
                run(output=partial_root, publish_events=True, events_per_cycle=2)
                partial = read_json(partial_root / "events/latest.json")
                self.assertIsNotNone(resolve(partial_root, partial, ids[3]))  # most recently observed
                self.assertIsNone(resolve(partial_root, partial, ids[4]))
                for name in ("points_24h", "points_7d", "areas", "recurrence", "rights"):
                    self.assertTrue((partial_root / partial[name]).is_file())
                self.assertTrue((partial_root / "events/changes/latest.json").is_file())

            version = run(publish_events=True, publish_briefs=True, ogc_url="https://gis.example.test/published/ogc")
            old = pointer()
            sizes(old)
            sighting, archived, first, second, survivor = ids[3], ids[4], *ids[6:9]
            large_id = ids[-1]
            observed = datetime.fromisoformat(core(old, large_id)["last_seen"]).astimezone(IST).date()
            brief = read_json(base.asset(root / "v" / version, f"briefs/{week_key(observed)}.json"))
            self.assertEqual(brief["india"]["largest_events"], [{
                "id": large_id, "last_observed_day": observed.isoformat(), "tree_cover_count": 3,
            }])
            gis = read_json(root / "ogc/collections/fire-events/items.geojson")
            event_ids = {feature["id"] for feature in gis["features"]}
            self.assertIn(sighting, event_ids)
            self.assertTrue(gis["truncated"])
            self.assertTrue(all(feature["geometry"]["type"] == "Point" for feature in gis["features"]))
            self.assertFalse((root / f"ogc/collections/fire-events/items/{archived}.geojson").exists())
            self.assertFalse((root / f"ogc/collections/fire-events/items/{ids[2]}.geojson").exists())
            old_revision = resolve(root, old, first)
            for index in (0, 1, 5):
                self.assertIsNone(resolve(root, old, ids[index]))
            self.assertEqual(core(old, ids[2])["tier"], "persistent_stationary_heat")
            self.assertNotIn("imagery", core(old, ids[2])["dossier"])
            self.assertNotIn("context", core(old, survivor)["dossier"])
            self.assertNotIn("passes", core(old, survivor)["dossier"])
            imagery = core(old, survivor)["dossier"]["imagery"]
            self.assertEqual(imagery["before"]["date"], (STAMP - timedelta(days=1)).date().isoformat())
            self.assertEqual(imagery["after"]["date"], (STAMP + timedelta(days=1)).date().isoformat())
            self.assertEqual(len(imagery["before"]["snapshots"]), 3)
            self.assertEqual(core(old, sighting)["tier"], "sighting")
            self.assertNotIn("imagery", core(old, sighting)["dossier"])
            self.assertEqual(core(old, archived)["id"], archived)
            files = read_json(root / old["events"]["listing"])["items"]
            home_listing = read_json(root / old["events"]["home"])
            home = home_listing["items"]
            self.assertTrue(0 < len(home) <= 24 and home_listing["truncated"])
            self.assertTrue(all(item["tier"] != "sighting" for item in home))
            self.assertEqual(files[0]["id"], sighting)
            self.assertNotIn(ids[2], {item["id"] for item in files})
            self.assertNotIn(archived, {item["id"] for item in files})
            rights = read_json(root / old["rights"])
            self.assertEqual(set(rights["datasets"]["fire_events"]),
                             {"firms", "noaa_nodd", "cdse", "worldcover", "natural_earth", "lgd", "survey_of_india",
                              "nasa_gibs", "lsasaf"})
            gibs = next(item for item in rights["upstream"] if item["id"] == "nasa_gibs")
            self.assertEqual(gibs["credit"], imagery["credit"])
            self.assertNotIn("nasa_gibs", rights["datasets"]["hotspot_points"])
            self.assertNotIn("lsasaf", rights["datasets"]["hotspot_points"])
            published_credit = next(item for item in rights["upstream"] if item["id"] == "lsasaf")
            self.assertEqual(published_credit["credit"],
                             "Contains modified EUMETSAT Meteosat-9 MSG-IODC FRP-PIXEL data 2026.")
            self.assertEqual(published_credit["status"], "Demonstration")
            for field in ("url", "license_url", "disclaimer_url", "consortium_url"):
                self.assertTrue(published_credit[field].startswith("https://"))
            large = core(old, ids[-1])
            self.assertEqual(published_credit, next(item for item in large["dossier"]["credits"]
                                                    if item.get("id") == "lsasaf"))
            pilot = large["dossier"]["meteosat"]
            self.assertTrue(pilot["partial"])
            self.assertEqual(pilot["pixel_count"], len(slots))
            self.assertEqual(pilot["first_detected_at"], slots[0].replace("+00:00", "Z"))
            self.assertEqual(pilot["last_detected_at"], slots[-1].replace("+00:00", "Z"))
            self.assertEqual(len(pilot["rows"]), MAX_METEOSAT_ROWS)
            self.assertNotIn("meteosat", core(old, ids[-2])["dossier"])
            for version in (root / "v").iterdir():
                event_dir = version / "events"
                if not event_dir.is_dir():
                    continue
                for path in event_dir.rglob("*"):
                    if path.is_file() and not path.name.startswith("."):
                        payload = path.read_bytes()
                        self.assertNotIn(PRIVATE_TOKEN.encode(), payload)
                        for coord in PRIVATE_VERTEX:
                            self.assertNotIn(str(coord).encode(), payload)
            summary_file = resolve(root, old, survivor)
            geometry = summary_file.with_name(core(old, survivor)["footprint"]["file"])
            self.assertTrue(shape(read_json(geometry)).is_valid)
            association_file = summary_file.with_name("association.json")
            self.assertEqual(summary_file.parts[-4], digest([
                ["%s/%s" % (survivor, file.name), sha256(file)] for file in (association_file, geometry, summary_file)
            ]))
            self.assertTrue(all(file.stat().st_size <= SUMMARY_BYTES for file in
                                (root / "v").glob("*/events/IN-*/summary.json")))

            merge(db, first, second)
            merge(db, second, survivor)
            merge(db, ids[0], survivor)
            original_rename, original_replace = Path.rename, Path.replace

            def before_promotion(path, target):
                if (path / "events").is_dir() and target.parent == root / "v":
                    raise OSError("simulated crash before event promotion")
                return original_rename(path, target)

            later = NOW + timedelta(minutes=5)
            with patch.object(Path, "rename", before_promotion), self.assertRaises(OSError):
                run(later, publish_events=True)
            self.assertEqual(pointer(), old)
            self.assertEqual(core(old, first)["kind"], "event")

            def after_promotion(path, target):
                if target == root / "latest.json":
                    candidate = read_json(path)
                    self.assertEqual(core(candidate, first)["survivor"], survivor)
                    self.assertTrue((root / candidate["rights"]).is_file())
                    raise OSError("simulated crash after event promotion")
                return original_replace(path, target)

            with patch.object(Path, "replace", after_promotion), self.assertRaises(OSError):
                run(later, publish_events=True)
            self.assertEqual(pointer(), old)
            self.assertEqual(core(old, second)["kind"], "event")

            with patch.object(publisher, "prune", side_effect=OSError("simulated crash after pointer swap")):
                with self.assertRaises(OSError):
                    run(later, publish_events=True)
            new = pointer()
            self.assertNotEqual(new, old)
            for alias in (first, second):
                self.assertEqual(core(new, alias), {"schema_version": 1, "kind": "merged", "id": alias,
                                                    "revision": 2, "survivor": survivor})
            self.assertIsNone(resolve(root, new, ids[0]))
            self.assertEqual(resolve(root, new, survivor), summary_file)
            self.assertEqual(core(old, first)["kind"], "event")
            self.assertEqual(run(later, publish_events=True), new["version"])

            run(later + timedelta(minutes=5), publish_events=True)
            self.assertTrue((root / old["events"]["id_index"]).exists())
            self.assertTrue(old_revision.exists())
            self.assertEqual(core(pointer(), first)["survivor"], survivor)
            self.assertEqual(resolve(root, pointer(), survivor), summary_file)
            run(later + timedelta(minutes=10), publish_events=False)
            self.assertFalse((root / "events/latest.json").exists())

            previous_file = resolve(root, new, survivor)
            with db.transaction():
                seed_dossier_inputs(db, survivor)
            with patch.dict(os.environ, {"FIMRA_CONTEXT_REFERENCE_VERSION": "synthetic-context",
                                         "FIMRA_FIRE_SETTLEMENT_BANDS": "0"}):
                run(later + timedelta(minutes=15), publish_events=True)
                detail = core(pointer(), survivor)["dossier"]
                self.assertEqual(len(detail["passes"]["rows"]), 2)
                self.assertIn("outline", detail["passes"]["rows"][0])
                self.assertEqual(detail["coverage"]["not_seen"], "Not seen in 3 expected passes · cloud unknown")
                self.assertEqual(detail["fixed_heat"]["band"], "5_km_or_more")
                self.assertNotIn("context", detail)
                self.assertNotEqual(resolve(root, pointer(), survivor), previous_file)
                db.execute("""
                    INSERT INTO detection_footprint_context (
                        detection_id, observed_at, reference_version, footprint_version, elevation_min_m, elevation_max_m,
                        slope_mean_deg, slope_max_deg, aspect_deg, flat, elevation_coverage, slope_coverage,
                        land_cover_shares, fixed_heat_catalog_sha256, settlement_band)
                    SELECT id, observed_at, 'synthetic-context', 'synthetic', 410, 640, 1.5, 18, 30, false, 1, 1,
                           '{"10":0.7,"40":0.3}', decode(repeat('aa', 32), 'hex'), 2
                    FROM detections WHERE source_key = 'dossier-synthetic'
                """)
                run(later + timedelta(minutes=15), publish_events=True)
                updated = core(pointer(), survivor)
                self.assertEqual(updated["revision"], 1)
                self.assertEqual(updated["dossier"]["context"]["terrain"]["elevation_m"], [410, 640])
                self.assertEqual(updated["dossier"]["context"]["land_cover_shares"]["40"], .3)
                self.assertIn("glo90", read_json(root / pointer()["rights"])["datasets"]["fire_events"])
                self.assertNotIn("settlement_band", updated["dossier"]["context"])
                with patch.dict(os.environ, {"FIMRA_FIRE_SETTLEMENT_BANDS": "1"}):
                    run(later + timedelta(minutes=15), publish_events=True)
                    enabled = core(pointer(), survivor)["dossier"]
                    self.assertEqual(enabled["context"]["settlement_band"], "2_to_5_km")
                    self.assertTrue(any(credit.get("id") == "ghsl" for credit in enabled["credits"]))
                    self.assertIn("ghsl", read_json(root / pointer()["rights"])["datasets"]["fire_events"])
                run(later + timedelta(minutes=15), publish_events=True)
                self.assertNotIn("settlement_band", core(pointer(), survivor)["dossier"]["context"])
                self.assertNotIn("ghsl", read_json(root / pointer()["rights"])["datasets"]["fire_events"])

            def add_weather(table, temperature):
                data = summarize_passes(1, [{"u": 3, "v": -4, "rh": 60, "temperature": temperature}])
                db.execute(SQL("INSERT INTO {} VALUES (%s, 1, %s, %s)").format(Identifier(table)),
                           (survivor, Jsonb(data), Jsonb({"private": PRIVATE_TOKEN})))

            add_weather("fire_event_weather", 30)
            run(later + timedelta(minutes=20), publish_events=True)
            live_file = resolve(root, pointer(), survivor).with_name("weather.json")
            self.assertEqual(read_json(live_file)["source"], "noaa_gfs")
            add_weather("fire_event_era5_weather", 25)
            run(later + timedelta(minutes=20), publish_events=True)
            archive_summary = resolve(root, pointer(), survivor)
            archive_weather = read_json(archive_summary.with_name("weather.json"))
            self.assertEqual(read_json(archive_summary)["revision"], 1)
            self.assertEqual(archive_weather["source"], "era5_land")
            self.assertEqual(archive_weather["temperature_max_c"], 25)
            self.assertEqual(read_json(live_file)["temperature_max_c"], 30)
            published_rights = read_json(root / pointer()["rights"])
            era_credit = next(item for item in published_rights["upstream"] if item["id"] == "era5_land")
            self.assertEqual(archive_weather["credit"], era_credit["credit"])
            self.assertNotIn("noaa_gfs", published_rights["datasets"]["fire_events"])
            self.assertNotIn(PRIVATE_TOKEN, str(archive_weather))

            db.execute("DELETE FROM fire_event_era5_weather WHERE event_id = %s", (survivor,))
            run(later + timedelta(minutes=25), publish_events=True)
            self.assertEqual(read_json(resolve(root, pointer(), survivor).with_name("weather.json"))["source"],
                             "noaa_gfs")
            db.execute("""
                UPDATE fire_event_products SET input_digest = repeat('c', 64),
                    coverage = jsonb_set(coverage, '{delivered_no_detection}', '4')
                WHERE event_id = %s AND revision = 1
            """, (survivor,))
            # A changed product digest must revisit the same event revision.
            with patch.object(events, "event_detail", wraps=events.event_detail) as render:
                run(later + timedelta(minutes=25), publish_events=True)
                self.assertEqual(render.call_count, 1)
            self.assertEqual(core(pointer(), survivor)["dossier"]["coverage"]["delivered_no_detection"], 4)

            # A second merge must revisit already-published upstream aliases
            # even though their own revisions and direct merge targets stayed put.
            merge(db, survivor, archived)
            run(later + timedelta(minutes=25), publish_events=True)
            for alias in (first, second, survivor):
                self.assertEqual(core(pointer(), alias)["survivor"], archived)

            with db.transaction():
                db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                db.execute("SET LOCAL TIME ZONE 'UTC'")
                _, sites = publisher.settings(db)
                _, full_pointer, _, _, _ = events.build_events(
                    db, root, later + timedelta(minutes=25), MASK, sites, POLICY, None, full_scan=True)
                current = pointer()["events"]
                for name in ("listing", "home"):
                    self.assertEqual((root / current[name]).read_bytes(), (root / full_pointer[name]).read_bytes())
                self.assertEqual(current["id_index"], full_pointer["id_index"])
                for event_id in ids:
                    selected = resolve(root, {"events": current}, event_id)
                    rebuilt = resolve(root, {"events": full_pointer}, event_id)
                    self.assertEqual(selected, rebuilt)
