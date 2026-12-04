"""Synthetic fixtures for sealed delivery, ledger revisions and candidate screening."""

import unittest
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path

from shapely import box, to_wkb

from feature_export import Inventory
from identity import reconcile
from parameters import digest, read_json
from replay import CLUSTER_TABLES, database, seal_batches
from sweep import GRID, candidates, shard_manifest


def group(keys, *, anchor=None, released=10, content="initial"):
    return dict(strong_keys=sorted(keys), anchor=anchor or keys[0], released=released, content=content)


class IdentityTest(unittest.TestCase):
    def test_late_pass_does_not_keep_changing_a_published_id(self):
        before = reconcile({}, {"first": group(["a", "b"])})
        after = reconcile(before, {"older-anchor": group(["late", "a", "b"], released=5, content="late")})
        self.assertEqual(list(after["events"]), ["first"])
        self.assertEqual(after["events"]["first"]["anchor"], "a")
        self.assertEqual(after["events"]["first"]["revision"], 2)
        self.assertEqual(after["lineage"], [])
        expected = digest(after)
        self.assertEqual(digest(reconcile(before, {"older-anchor": group(["late", "a", "b"], released=5,
                                                                       content="late")})), expected)
        self.assertEqual(digest(reconcile(after, {"older-anchor": group(["late", "a", "b"], released=15,
                                                                      content="late")})), expected)

    def test_provider_replacement_under_same_pixel_key_revises_id(self):
        before = reconcile({}, {"current": group(["physical-pixel"])})
        after = reconcile(before, {"corrected": group(["physical-pixel"], content="replaced footprint")})
        self.assertEqual(after["events"]["current"]["revision"], 2)
        self.assertEqual(after["events"]["current"]["content"], "replaced footprint")

    def test_merge_keeps_oldest_then_lowest_id(self):
        before = reconcile({}, {"b": group(["b1", "b2"]), "a": group(["a1"]), "c": group(["c1"], released=11)})
        changed = {"new": group(["b1", "b2", "a1", "c1"])}
        after = reconcile(before, changed)
        self.assertEqual(list(after["events"]), ["a"])
        self.assertEqual(after["retired"], ["b", "c"])
        self.assertEqual([(edge["predecessor"], edge["successors"], edge["relation"]) for edge in after["lineage"]],
                         [("b", ["a"], "merge"), ("c", ["a"], "merge")])
        self.assertEqual(digest(after), digest(reconcile(before, dict(reversed(list(changed.items()))))))

    def test_split_requires_unique_largest_continuation_and_original_anchor(self):
        before = reconcile({}, {"first": group(["a", "b", "c"])})
        after = reconcile(before, {"large": group(["a", "b"]), "small": group(["c"])})
        self.assertEqual(set(after["events"]), {"first", "small"})
        self.assertEqual(after["lineage"][0]["successors"], ["first", "small"])
        self.assertEqual(after["lineage"][0]["relation"], "split")

        uncertain = reconcile(before, {"first": group(["a"]), "other": group(["b", "c"])})
        self.assertNotIn("first", uncertain["events"])
        self.assertEqual(uncertain["retired"], ["first"])
        self.assertEqual(uncertain["lineage"][0]["relation"], "superseded")
        tied = reconcile(before, {"one": group(["a"]), "two": group(["b"])})
        self.assertNotIn("first", tied["events"])

    def test_passes_wait_for_last_version_and_reorder_within_a_batch(self):
        with closing(database(":memory:")) as db:
            db.executescript(CLUSTER_TABLES)
            db.executemany("INSERT INTO clusters (key, pass_key, observed, close_at) VALUES (?, ?, ?, ?)", [
                ("first-ready", "middle", 20, 25),
                ("late-earlier", "prior", 10, 29),
                ("same-pass", "prior", 11, 29),
                ("replaced", "old", 5, 35),
            ])
            self.assertEqual(seal_batches(db, buffer_seconds=10), 2)
            rows = list(db.execute("SELECT key, release_at FROM clusters ORDER BY release_at, observed, key"))
        self.assertEqual([tuple(row) for row in rows], [
            ("late-earlier", 35), ("same-pass", 35), ("first-ready", 35), ("replaced", 45),
        ])


class CandidateTest(unittest.TestCase):
    def test_grid_covers_each_requested_value_and_is_deterministic(self):
        baseline = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")
        screen = candidates(baseline)
        all_configs = candidates(baseline, full=True)
        self.assertEqual(digest(screen), digest(candidates(baseline)))
        self.assertEqual(len(all_configs), 972)
        for name, values in GRID.items():
            self.assertEqual({item["parameters"][name] for item in all_configs}, set(values))
            self.assertLessEqual(set(values), {item["parameters"][name] for item in [*screen, baseline]})

    def test_shard_halos_and_missing_manifest_rows(self):
        day = dict(day="2026-03-04", rows=20, files=[{"path": "tile=40_10/part-01.parquet"},
                                                    {"path": "tile=42_10/part-01.parquet"}])
        shard = {"cores": [{"day": day["day"], "tile": [39, 10]}], "tiles_halo": 1}
        subset = shard_manifest({"content_sha256": "original", "days": [day]}, shard)
        self.assertIsNone(subset["days"][0]["rows"])
        self.assertEqual(subset["days"][0]["files"], day["files"][:1])
        self.assertEqual(day["rows"], 20)

    def test_inventory_window_and_ambiguity(self):
        start = datetime(2026, 3, 1, 23, 58, tzinfo=UTC)
        end = start + timedelta(minutes=8)
        row = dict(id="orbit-1", satellite="NOAA-20", instrument="VIIRS", pass_start=start.isoformat(),
                   pass_end=end.isoformat(), bounds=to_wkb(box(75, 20, 78, 23)).hex())
        inventory = Inventory([row])
        self.assertEqual(inventory.match("NOAA-20", "VIIRS", start + timedelta(minutes=4), 76, 21),
                         ("orbit-1", end))
        self.assertIsNone(inventory.match("NOAA-20", "VIIRS", end, 76, 21))
        self.assertIsNone(inventory.match("NOAA-20", "VIIRS", start, 70, 21))
        self.assertIsNone(inventory.match("NOAA-21", "VIIRS", start, 76, 21))
        self.assertIsNone(Inventory([row, dict(row, id="orbit-2")]).match("NOAA-20", "VIIRS", start, 76, 21))


if __name__ == "__main__":
    unittest.main()
