"""Check IST windows, archive claims, ranking and immutable brief delivery."""

import gzip
import os
import sqlite3
import tempfile
import unittest
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from uuid import uuid4

from osgeo import gdal

from admin_assignment import assign_admin_day
from publication_area_cache import COMPARISON_SATELLITES, DAY, IST
from publication_briefs import (
    INDEX, PRIORITY_INDEX, complete_archive_days, full_seasons, period_details, periods, week_key,
)
from publication_recurrence import CACHE, INDEX as RECURRENCE_INDEX, TILES, repeated_districts
from publish_fire_map import publish, read_json
from test_publish_fire_map import MASK, POLICY, asset, database, insert, synthetic_admin_version, threshold


def local(day, hour=0):
    return datetime(day.year, day.month, day.day, hour, tzinfo=IST)


class BriefRules(unittest.TestCase):
    def test_week_and_season_roll_at_ist_midnight(self):
        for moment, before_week, after_week, before_season, after_season in (
            (local(date(2025, 12, 29)), "2025-W52", "2026-W01", "season-2025", "season-2025"),
            (local(date(2025, 11, 1)), "2025-W44", "2025-W44", "season-2024", "season-2025"),
            (local(date(2026, 7, 1)), "2026-W27", "2026-W27", "season-2025", "season-2025"),
        ):
            for tick, week, season in (
                (moment - timedelta(microseconds=1), before_week, before_season), (moment, after_week, after_season),
            ):
                today = tick.astimezone(UTC).astimezone(IST).date()
                weeks = {key for key, *_ in periods(today) if "-W" in key}
                self.assertEqual(max(weeks), week)
                self.assertEqual(list(periods(today))[-1][0], season)
        start, end = date(2025, 11, 1), date(2026, 7, 1)
        self.assertTrue(period_details(start, end, end - DAY, set(), ())["in_progress"])
        self.assertFalse(period_details(start, end, end, set(), ())["in_progress"])

    def test_gaps_partial_days_and_week_53(self):
        monday = date(2025, 1, 6)
        first = local(monday)
        before = first - timedelta(hours=4)
        middle = first + timedelta(hours=5)
        end = first + DAY * 2
        sat, other = COMPARISON_SATELLITES
        archive = {before.date(): [(sat, before, middle), (other, before, first)],
                   middle.date(): [(sat, middle, end), (other, first + timedelta(minutes=1), end)]}
        self.assertEqual(complete_archive_days(archive), {monday + DAY})
        previous = monday - 7 * DAY
        earlier = date(2024, 1, 8)
        references = (("previous", previous, previous + 2 * DAY, None),
                      ("earlier", earlier, earlier + 2 * DAY, 2023))
        covered = {monday, monday + DAY, previous, previous + DAY, earlier + DAY}
        details = period_details(monday, monday + 7 * DAY, monday + 2 * DAY, covered, references)
        self.assertEqual([item["period"] for item in details["references"]], ["previous"])
        self.assertEqual(period_details(monday, monday + 7 * DAY, monday + 2 * DAY, {previous}, references)
                         ["references"][0]["covered_days"], 1)
        self.assertEqual((details["covered_days"], details["completed_days"]), (2, 2))
        self.assertEqual(period_details(monday, monday + 7 * DAY, monday, covered, references)["references"], [])
        week53 = date.fromisocalendar(2026, 53, 1)
        start, end, references = next(row[1:] for row in periods(week53 + 7 * DAY) if row[0] == "2026-W53")
        self.assertEqual((start, end), (week53, week53 + 7 * DAY))
        self.assertEqual(len(references), 1)  # No earlier covered ISO year has week 53.

    def test_qualification_and_ties(self):
        first, end = date(2024, 11, 1), date(2026, 7, 1)
        covered = {first + offset * DAY for offset in range((end - first).days)}
        self.assertEqual(full_seasons(covered, end), [2024, 2025])
        self.assertEqual(full_seasons(covered, end - DAY), [2024])
        covered.remove(first)
        self.assertEqual(full_seasons(covered, end), [2025])
        places = {f"district/{code}": {"name": "Demo District", "lgd_code": str(code),
                                      "state_name": "Demo State", "state_lgd_code": "9"}
                  for code in (9, 10, 20, 30)}
        with sqlite3.connect(":memory:") as db:
            db.executescript(CACHE)
            db.executemany("INSERT INTO areas VALUES (?, ?, ?)", [
                ("2025-02-02", "district/9", 2024), ("2026-02-01", "district/9", 2025),
                ("2025-02-01", "district/9", 2024), ("2025-02-01", "district/10", 2024),
                ("2026-02-01", "district/10", 2025), ("2024-02-01", "district/20", 2023),
                ("2026-02-01", "district/20", 2025), ("2024-02-01", "district/30", 2023),
                ("2025-02-01", "district/30", 2024), ("2026-02-01", "district/30", 2025),
            ])
            self.assertEqual(repeated_districts(db, places, [2024]), [])
            self.assertEqual([row["lgd_code"] for row in repeated_districts(db, places, [2025, 2024])],
                             ["9", "10", "30"])
            self.assertEqual([row["lgd_code"] for row in repeated_districts(db, places, [2023, 2024, 2025])],
                             ["30", "9", "10", "20"])


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the shared publisher test database")
class BriefPublicationIntegration(unittest.TestCase):
    def test_published_briefs_are_sparse_and_reused(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            start = local(date(2025, 11, 1))
            end = local(date(2027, 7, 1))
            cutoff = local(date(2027, 7, 5), 1).astimezone(UTC)
            admin = f"synthetic-briefs-{uuid4().hex}"
            threshold(db, admin)
            db.execute(Path("/admin.sql").read_text())
            synthetic_admin_version(db, admin, "Demo Brief District")
            for product in ("VIIRS_NOAA20_SP", "VIIRS_NOAA21_SP"):
                db.execute("""
                    INSERT INTO ingest_runs (kind, source, product, window_start, window_end,
                                             started_at, finished_at, fetched_at, status, coverage_key)
                    VALUES ('backfill', 'firms', %s, %s, %s, %s, %s, %s, 'succeeded', 'synthetic-briefs')
                """, (product, start, end, end, end, end))

            for i, day in enumerate((date.fromisocalendar(2026, 10, 1), date.fromisocalendar(2027, 10, 1),
                                     date(2027, 7, 4), date(2027, 7, 5))):
                stamp = local(day) + timedelta(minutes=20)
                db.execute("SELECT ensure_detection_partition(%s)", (stamp.astimezone(UTC).date(),))
                insert(db, f"brief-fixture-{i}", stamp, 79, 22, 90, product="VIIRS_NOAA20_SP")
            db.execute("INSERT INTO fire_map_admin_versions (source_version) VALUES (%s)", (admin,))
            while assign_admin_day(db, admin) is not None:
                pass

            def run(minutes, **switches):
                return root / "v" / publish(db, root, cutoff + timedelta(minutes=minutes), MASK, POLICY,
                                            day_count=2, month_count=1, admin_source_version=admin, **switches)

            run(0)
            self.assertNotIn("briefs", read_json(root / "latest.json"))
            version = run(1, publish_briefs=True, publish_priority=True)
            index = read_json(asset(version, INDEX))
            self.assertEqual(index["current_week"], "2027-W27")
            today = read_json(asset(version, "briefs/2027-W27.json"))
            before = read_json(asset(version, "briefs/2027-W26.json"))
            self.assertEqual((before["india"]["detections"], today["india"]["detections"]), (1, 1))
            self.assertEqual((before["in_progress"], today["in_progress"]), (False, True))
            self.assertEqual(today["references"], [])
            week = read_json(asset(version, "briefs/2027-W10.json"))
            self.assertEqual([row["season"] for row in week["references"]], [None, 2025])
            regional = read_json(root / week["states"]["9001"])["areas"]
            self.assertEqual(regional["district/9101"]["references"]["2026-W10"], [1, 1])
            self.assertNotIn("district/9102", regional)
            season = read_json(asset(version, "briefs/season-2026.json"))
            self.assertEqual([row["season"] for row in season["references"]], [2025])
            self.assertFalse(season["in_progress"])
            ranking = read_json(asset(version, PRIORITY_INDEX))
            self.assertEqual(ranking["seasons_used"], [2025, 2026])
            recurrence = read_json(asset(version, RECURRENCE_INDEX))
            self.assertEqual(recurrence["coverage"]["complete_seasons"], 2)
            self.assertEqual(recurrence["priority_seasons"], ranking["seasons_used"])
            self.assertEqual([(row["lgd_code"], row["seasons_with_detections"]) for row in ranking["districts"]],
                             [("9101", 2)])
            with gdal.OpenEx(str(asset(version, TILES)), gdal.OF_VECTOR) as grid:
                cells = grid.GetLayerByName("recurrence")
                self.assertEqual({f.GetField("repeated_seasons") for f in cells}, {2})

            manifest = read_json(version / "manifest.json")
            files = {key: info["path"] for key, info in manifest["files"].items() if key.startswith("briefs/")}
            payloads = [(root / path).read_bytes() for path in set(files.values())]
            for payload in payloads:
                for name in ("geometry", "coordinates", "bbox", "centroid", "private_note"):
                    self.assertNotIn(f'"{name}":'.encode(), payload)
            print(f"brief fixture: {len(payloads)} objects, {sum(map(len, payloads))} raw bytes, "
                  f"{sum(len(gzip.compress(data, mtime=0)) for data in payloads)} gzip bytes")
            print(f"brief fixture recurrence grid: {asset(version, TILES).stat().st_size} bytes")
            next_version = run(2, publish_briefs=True, publish_priority=True)
            self.assertNotEqual(version, next_version)
            self.assertTrue(all(asset(next_version, key) == root / path for key, path in files.items()))
            self.assertEqual(asset(next_version, TILES), asset(version, TILES))
            print("brief fixture unchanged cycle: 0 new objects and 0 new object bytes")

            stamp = local(date(2027, 7, 5)) + timedelta(minutes=40)
            insert(db, "brief-fixture-late", stamp, 79, 22, 90, product="VIIRS_NOAA20_SP")
            while assign_admin_day(db, admin) is not None:
                pass
            changed = run(3, publish_briefs=True, publish_priority=True)
            self.assertEqual(read_json(asset(changed, "briefs/2027-W27.json"))["india"]["detections"], 2)
            self.assertEqual(asset(changed, TILES), asset(version, TILES))
            changed_files = [asset(changed, key).read_bytes() for key, path in files.items()
                             if asset(changed, key) != root / path]
            self.assertEqual(len(changed_files), 3)
            print(f"brief fixture late detection cycle: {len(changed_files)} objects, "
                  f"{sum(map(len, changed_files))} raw bytes, "
                  f"{sum(len(gzip.compress(data, mtime=0)) for data in changed_files)} gzip bytes")

            only_briefs = run(4, publish_briefs=True)
            self.assertIsNone(read_json(asset(only_briefs, INDEX))["repeated_detections"])
            self.assertNotIn(PRIORITY_INDEX, read_json(only_briefs / "manifest.json")["files"])
            with gdal.OpenEx(str(asset(only_briefs, TILES)), gdal.OF_VECTOR) as grid:
                self.assertEqual(grid.GetLayerByName("recurrence").GetLayerDefn().GetFieldIndex("repeated_seasons"), -1)
            run(5, publish_priority=True)
            self.assertNotIn("briefs", read_json(root / "latest.json"))
            db.execute("DELETE FROM detections WHERE source_key LIKE 'brief-fixture-%'")
            db.execute("DELETE FROM ingest_runs WHERE coverage_key = 'synthetic-briefs'")
