"""Synthetic area aggregation, season comparisons and file budgets."""

import gzip
import random
import sqlite3
import string
import tempfile
import unittest
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from publication_area_cache import SCHEMA, replace_day, refreshed_cache, rolling, scan_day
from publication_areas import (
    AreaFiles, search_shards, season_bins, shard_parts, write_areas, year_metadata,
)
from publication_files import read_json
from publication_objects import ObjectStore

CUTOFF = datetime(2026, 3, 4, 18, 30, tzinfo=UTC)
NO_GAPS = {"feeds": []}
PLACES = {
    "india": {"name": "India"},
    "state/90": {"name": "Demo State", "lgd_code": "90", "url": "/places/demo-state-90"},
    "district/901": {"name": "Demo North", "lgd_code": "901", "state_lgd_code": "90",
                     "url": "/places/demo-state-90/demo-north-901"},
    "district/902": {"name": "Demo South", "lgd_code": "902", "state_lgd_code": "90",
                     "url": "/places/demo-state-90/demo-south-902"},
    "district/903": {"name": "Demo West", "lgd_code": "903", "state_lgd_code": "90",
                     "url": "/places/demo-state-90/demo-west-903"},
}


def synthesize(observations):
    def scan(db, start, end, *, area_counts, **kwargs):
        for stamp, district, eligible, product, frp in observations:
            if start <= stamp < end:
                area_counts({"anchor_time": stamp, "product": product, "frp_mw": frp,
                             "state_lgd_code": "90", "district_lgd_code": district}, eligible)
        yield from ()
    return scan


class AreaTests(unittest.TestCase):
    def test_exact_rolling_and_local_days_with_cross_district_observations(self):
        hour = timedelta(hours=1)
        second = timedelta(seconds=1)
        rows = [
            (CUTOFF - 24 * hour, "901", True, "VIIRS_NOAA20_SP", 5.0),
            (CUTOFF - second, "901", True, "VIIRS_NOAA20_SP", 10.0),
            (CUTOFF - hour, "902", True, "SLSTR_S3A_FRP", 20.0),
            (CUTOFF - hour, "902", False, "MODIS_SP", 120.0),
            (CUTOFF, "902", True, "SLSTR_S3A_FRP", None),
            (CUTOFF + second, "903", True, "VIIRS_NOAA21_SP", 40.0),
        ]
        with tempfile.TemporaryDirectory() as tmp, sqlite3.connect(":memory:") as cache:
            cache.executescript(SCHEMA)
            root = Path(tmp)
            for day in ("2026-03-03", "2026-03-04"):
                with patch("publication_area_cache.observations", side_effect=synthesize(rows)):
                    daily, timeline = scan_day(None, day, {}, True)
                replace_day(cache, day, day, daily, timeline, True)
            first = AreaFiles(ObjectStore(root, root / ".first"), None, {})
            state = write_areas(first, {}, cache, PLACES, CUTOFF, NO_GAPS)
            first.store.commit()
            cache.execute("DELETE FROM dirty")
            summary = read_json(root / first.files["areas/state/90/summary.json"]["path"])
            self.assertEqual(summary["daily"], [["2026-03-04", [3, 4, 2]], ["2026-03-05", [1, 1, 0]]])
            last_day = summary["periods"]["last_24h"]
            self.assertEqual((last_day["map_detections"], last_day["all_land_detections"],
                              last_day["observed_fire_days"]), (3, 4, 2))
            self.assertEqual(summary["periods"]["last_7d"]["observed_fire_days"], 2)
            self.assertEqual(last_day["frp_by_sensor_family"], {
                "slstr": {"observations": 2, "with_frp": 1, "min_mw": 20.0, "max_mw": 20.0},
                "viirs": {"observations": 1, "with_frp": 1, "min_mw": 10.0, "max_mw": 10.0},
            })
            self.assertEqual(summary["top_areas"]["last_24h"], [["902", 2], ["901", 1]])
            empty = read_json(root / first.files["areas/district/903/summary.json"]["path"])
            self.assertEqual(empty["daily"], [])
            self.assertEqual(empty["periods"]["last_7d"]["observed_fire_days"], 0)
            second_output = AreaFiles(ObjectStore(root, root / ".next"), root / "v" / "first", first.files)
            write_areas(second_output, state, cache, PLACES, CUTOFF + second, NO_GAPS)
            second_output.store.commit()
            self.assertEqual(first.files["areas/district/901/summary.json"],
                             second_output.files["areas/district/901/summary.json"])
            national = read_json(root / second_output.files["areas/india/summary.json"]["path"])
            self.assertEqual(national["daily"][-1], ["2026-03-05", [2, 2, 1]])
            self.assertEqual(national["top_areas"]["last_24h"], [["90", 4]])

    def test_partial_archive_and_same_elapsed_viirs(self):
        archive, old_pairs = year_metadata(2023, date(2025, 3, 4), [])
        self.assertEqual(archive["partial_reasons"], ["archive_starts_during_season"])
        self.assertEqual(old_pairs, [])
        old_bins = season_bins(2023, date(2025, 3, 4), {}, {}, old_pairs, False)
        self.assertEqual(old_bins["monthly"][2:4], [["2024-01", None], ["2024-02", [0, 0, 0]]])
        gap = {"source": "firms", "product": "VIIRS_NOAA20_SP", "reason": "unresolved_archive_windows",
               "from": "2025-02-17T00:00:00Z", "to": "2025-02-18T00:00:00Z"}
        current, pairs = year_metadata(2024, date(2025, 3, 4), [gap])
        self.assertEqual(current["partial_reasons"], ["season_in_progress", "known_source_gaps"])
        self.assertEqual(current["known_source_gaps"], [gap])
        self.assertEqual(pairs[0], ("2025-02-02", "2024-02-02"))
        self.assertEqual(pairs[-1], ("2025-03-03", "2024-03-02"))
        matched = dict(pairs)
        self.assertNotIn("2025-02-17", matched)
        self.assertNotIn("2025-02-18", matched)
        cohort = {"2025-02-01": 5, "2025-02-02": 10, "2024-02-02": 4, "2025-02-17": 9, "2025-03-04": 12}
        bins = season_bins(2024, date(2025, 3, 4), {"2025-02-02": [24, 30, 17]}, cohort, pairs, True)
        self.assertEqual(bins["monthly"][3], ["2025-02", [24, 30, 17]])
        self.assertEqual(bins["comparison"], {"viirs_map_detections": 10, "previous_viirs_map_detections": 4})
        # 1 and 2 February share week 13, 17 February is in week 15 and 4 March in week 17, which is not over.
        self.assertEqual(bins["weekly_comparable"], [0] * 13 + [15, 0, 9, 0, 12])
        archived = season_bins(2023, date(2025, 3, 4), {}, {"2024-02-01": 9, "2024-02-08": 3, "2024-06-30": 2}, [], False)
        self.assertEqual(archived["weekly_comparable"], [None] * 14 + [3] + [0] * 19 + [2],
                         "The archive starts inside week 13")

    def test_monthly_bins_include_an_archive_start_mid_month(self):
        start = datetime(2024, 2, 15, tzinfo=UTC)
        with patch("publication_areas.ARCHIVE_START", start):
            bins = season_bins(2023, date(2024, 2, 17), {"2024-02-15": [2, 4, 1]}, {}, [], True)
        self.assertEqual(bins["monthly"][2:5], [["2024-01", None], ["2024-02", [2, 4, 1]], ["2024-03", None]])

    def test_retry_reuses_clean_utc_days_and_remembers_dirty_ist_days(self):
        stamp = CUTOFF + timedelta(hours=2)
        rows = [(stamp - timedelta(hours=4), "901", True, "VIIRS_NOAA21_SP", 4),
                (stamp, "902", True, "VIIRS_NOAA21_SP", 7)]
        days = {"2026-03-03": "unchanged", "2026-03-04": "initial"}
        with tempfile.TemporaryDirectory() as tmp, patch(
            "publication_area_cache.observations", side_effect=synthesize(rows)
        ) as scan:
            path = Path(tmp) / "areas.sqlite"
            with refreshed_cache(path, None, days, stamp):
                pass
            self.assertEqual(scan.call_count, 2)
            days["2026-03-04"] = "corrected"
            rows.pop()
            with self.assertRaisesRegex(RuntimeError, "before pointer swap"):
                with refreshed_cache(path, None, days, stamp):
                    raise RuntimeError("before pointer swap")
            with refreshed_cache(path, None, days, stamp) as cache:
                dirty = set(cache.execute("SELECT * FROM dirty"))
                self.assertIn(("district/902", "2026-03-05"), dirty)
                self.assertNotIn(("district/901", "2026-03-04"), dirty)
                self.assertFalse(any(row[1] == "district/902" for row in rolling(cache, stamp, timedelta(days=1))))
            self.assertEqual(scan.call_count, 3)
            with refreshed_cache(path, None, days, stamp) as cache:
                self.assertEqual(list(cache.execute("SELECT * FROM dirty")), [])

    def test_file_budgets_at_national_scale(self):
        places = {"india": PLACES["india"]}
        for index in range(40):
            state = str(10 + index)
            places[f"state/{state}"] = {
                "name": f"Example State {index}", "name_hi": None, "lgd_code": state,
                "slug": f"example-state-{index}-{state}", "url": f"/places/example-state-{index}-{state}",
            }
            for j in range(20):
                code = str(1000 + 20 * index + j)
                places[f"district/{code}"] = {
                    "name": f"Example Forest District {j}", "name_hi": None, "lgd_code": code,
                    "state_name": f"Example State {index}", "state_lgd_code": state,
                    "slug": f"example-forest-district-{j}-{code}",
                    "url": f"/places/example-state-{index}-{state}/example-forest-district-{j}-{code}",
                }
        with tempfile.TemporaryDirectory() as tmp, sqlite3.connect(":memory:") as cache:
            cache.executescript(SCHEMA)
            root = Path(tmp)
            start = date(2025, 11, 1)
            for offset in range(242):
                day = (start + timedelta(days=offset)).isoformat()
                cache.executemany("INSERT INTO daily VALUES (?, ?, ?, 'viirs', 1, ?, ?, 1, 5, 11)",
                                  ((day, day, area, offset + j + 10, j % 7 + offset % 13 + 1)
                                   for j, area in enumerate(places)))
            cutoff = datetime(2026, 7, 1, tzinfo=UTC)
            output = AreaFiles(ObjectStore(root, root / ".stage"), None, {})
            write_areas(output, {}, cache, places, cutoff, NO_GAPS)
            output.store.commit()
            sizes = {name: len(gzip.compress((root / record["path"]).read_bytes(), compresslevel=5))
                     for name, record in output.files.items()}
            self.assertLessEqual(sizes["areas/index.json"], 15_000)
            self.assertLessEqual(sum(sizes.values()), 65_000_000)
            for name, size in sizes.items():
                if name.startswith("seasons/"):
                    self.assertLessEqual(size, 24_000)
                elif "/seasons/" in name or "/search/" in name:
                    self.assertLessEqual(size, 20_000)
                elif name.endswith("/districts.json"):
                    self.assertLessEqual(size, 12_000)
                elif name.endswith("/summary.json"):
                    self.assertLessEqual(size, 15_000)
                    self.assertLessEqual(sizes["areas/index.json"] + size, 30_000)

    def test_oversized_search_prefix_splits(self):
        rng = random.Random(7)
        places = {str(j): {"name": "Forest " + "".join(rng.choices(string.ascii_letters, k=80)), "lgd_code": str(j)}
                  for j in range(400)}
        parts = list(shard_parts(search_shards(places)["fo"]))
        self.assertGreater(len(parts), 1)
        self.assertEqual([place for part in parts for place in part["places"]], list(places.values()))
