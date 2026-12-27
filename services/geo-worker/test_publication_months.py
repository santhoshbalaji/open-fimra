"""Months in India: borders, counts, points, large fires, late data and the time limit."""

import csv
import io
import json
import os
import sqlite3
import tempfile
import time
import unittest
from collections import defaultdict
from contextlib import closing
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from publication_area_cache import IST, SCHEMA, replace_day, scan_day
from publication_files import digest, read_json, write_json
from publication_formats import daily
from publication_months import MAP_AGAIN, Months, bounds, dot_frame, across, down, utc_days

if os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test":
    from publish_fire_map import prune, publish
    from test_publish_fire_map import MASK, POLICY, asset, database, insert, threshold

DAY = timedelta(days=1)
PLACES = {
    "india": {"name": "India"},
    "state/90": {"name": "Demo State", "lgd_code": "90", "url": "/places/demo-state-90"},
    "state/91": {"name": "Quiet State", "lgd_code": "91", "url": "/places/quiet-state-91"},
    "district/901": {"name": "Demo North", "lgd_code": "901", "state_lgd_code": "90", "url": "/places/demo-state-90/demo-north-901"},
    "district/902": {"name": "Demo South", "lgd_code": "902", "state_lgd_code": "90", "url": "/places/demo-state-90/demo-south-902"},
}


def india(*parts):
    return datetime(*parts, tzinfo=IST).astimezone(UTC)


class Observed:
    """One made-up hotspot. Other land has no point, only a count."""

    def __init__(self, stamp, lon=79.5, lat=21.5, district="901", state="90", tree=True, satellite="NOAA-20"):
        self.stamp, self.lon, self.lat, self.tree, self.satellite = stamp, lon, lat, tree, satellite
        self.state, self.district = state, district

    def row(self, number):
        point = None
        if self.tree:
            point = {"hotspot_id": str(number), "observed_at": self.stamp, "longitude": self.lon, "latitude": self.lat,
                     "source": "firms", "product": "VIIRS_NOAA20_SP", "satellite": self.satellite, "instrument": "VIIRS",
                     **dict.fromkeys(("scan_m", "track_m", "brightness_k", "frp_mw", "confidence", "day_night")),
                     "tree_cover_share": 80.0, "source_records": "[]", "state": None, "state_lgd_code": self.state,
                     "district": None, "district_lgd_code": self.district}
        return self.stamp, self.lat, self.lon, "in_tree_cover" if self.tree else "outside_tree_cover", "firms", point


class Publication:
    """The parts of the publisher that a month reads, with made-up days."""

    def __init__(self, root, observed, as_of, fires=()):
        self.root, self.as_of = root, as_of
        (root / ".publisher/days").mkdir(parents=True)
        (root / "v").mkdir()
        self.cache = root / ".publisher/areas.sqlite3"
        self.days, self.inputs = {}, {}
        with closing(sqlite3.connect(self.cache)) as cache:
            cache.executescript(SCHEMA)
            cache.commit()
        self.fires(fires)
        self.observe(observed)
        self.months = Months(root)

    def observe(self, observed):
        by_day = defaultdict(list)
        for item in observed:
            by_day[item.stamp.date()].append(item)
        first = min([*by_day, *self.inputs], default=self.as_of.date())
        with closing(sqlite3.connect(self.cache)) as cache, cache:
            day = first
            while day <= self.as_of.date():
                key = digest([str(day), [vars(item) | {"stamp": str(item.stamp)} for item in by_day[day]]])
                if key != self.inputs.get(day):
                    path = self.root / ".publisher/days" / str(day) / key
                    path.mkdir(parents=True)
                    daily(path, (item.row(number) for number, item in enumerate(by_day[day])))
                    self.days[str(day)], self.inputs[day] = path, key
                    with patch("publication_area_cache.observations", side_effect=self.scan(by_day[day])):
                        rows, recent = scan_day(None, str(day), {}, True)
                    replace_day(cache, str(day), key, rows, recent, True)
                day += DAY

    @staticmethod
    def scan(items):
        def observations(db, start, end, *, area_counts, **_):
            for item in items:
                area_counts({"anchor_time": item.stamp, "product": "VIIRS_NOAA20_SP", "frp_mw": None,
                             "state_lgd_code": item.state, "district_lgd_code": item.district}, item.tree)
            yield from ()
        return observations

    def fires(self, fires):
        current = {}
        for number, (event, first, last, state, district, tier) in enumerate(fires):
            folder = self.root / "v" / f"key{number}" / "events" / event
            folder.mkdir(parents=True, exist_ok=True)
            write_json(folder / "summary.json", {"state_lgd_code": state, "district_lgd_code": district})
            row = {"id": event, "tier": tier, "state_name": None, "district_name": None, "first_seen": first.isoformat(),
                   "last_seen": last.isoformat(), "viirs_count": 9 + number}
            current[event] = [number, f"key{number}", [79.5, 21.5], "", [], [], None, row]
        folder = self.root / "v/catalogue/events"
        folder.mkdir(parents=True, exist_ok=True)
        write_json(folder / ".refs.json", {"current": current})

    def build(self, seconds=600, places=PLACES):
        self.months.plan(self.inputs, self.days, places, "catalogue", self.cache, self.as_of, [])
        return self.months.refresh(seconds)

    def index(self):
        return {row["month"]: row for row in self.months.index({})["months"]}

    def month(self, month):
        return read_json(self.root / self.index()[month]["file"])

    def points(self, month):
        """Read the points as the site does."""
        summary, found = self.month(month), []
        start = datetime.fromisoformat(summary["starts_at"])
        for path in read_json(self.root / summary["boxes"]).values():
            box = read_json(self.root / path)
            for x, y, minute, satellite in zip(box["x"], box["y"], np.cumsum(box["minutes"]), box["satellite"], strict=True):
                found.append((round(box["west"] + x / box["steps"], 4), round(box["south"] + y / box["steps"], 4),
                              start + timedelta(minutes=int(minute)), box["satellites"][satellite]))
        return sorted(found, key=lambda point: point[2])


class MonthTests(unittest.TestCase):
    def publication(self, observed, as_of, fires=()):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return Publication(Path(folder.name), observed, as_of, fires)

    def test_calendar(self):
        self.assertEqual(bounds("2024-12"), (date(2024, 12, 1), date(2025, 1, 1)))
        self.assertEqual([str(utc_days("2024-02")[i]) for i in (0, -1)], ["2024-01-31", "2024-02-29"])

    def test_month_borders_follow_midnight_in_india(self):
        published = self.publication([
            Observed(india(2025, 10, 31, 23, 59)), Observed(india(2025, 11, 1, 0, 0), satellite="NOAA-21"),
            Observed(india(2025, 11, 30, 23, 59)), Observed(india(2025, 12, 1, 0, 0), tree=False),
        ], india(2025, 12, 2, 12))
        published.build()
        index = published.index()
        self.assertEqual([(row["month"], row["hotspots"], row["other_land"]) for row in index.values()],
                         [("2025-10", 1, 0), ("2025-11", 2, 0), ("2025-12", 0, 1)])
        self.assertEqual([index[month]["until"] for month in index], [None, None, "2025-12-02T06:30:00Z"])
        self.assertEqual(published.points("2025-11"), [
            (79.5, 21.5, india(2025, 11, 1), "NOAA-21"), (79.5, 21.5, india(2025, 11, 30, 23, 59), "NOAA-20")])
        november = published.month("2025-11")
        self.assertEqual((november["days"][0], november["days"][-1], len(november["days"])), (1, 1, 30))
        self.assertEqual(published.month("2025-12")["last_day"], "2025-12-02")

    def test_leap_day_and_the_first_day_of_the_archive(self):
        published = self.publication([
            Observed(datetime(2024, 1, 31, 20, tzinfo=UTC)), Observed(datetime(2024, 2, 1, 0, 5, tzinfo=UTC)),
            Observed(india(2024, 2, 29, 13)),
        ], india(2024, 3, 2))
        published.build()
        february = published.month("2024-02")
        self.assertEqual((february["hotspots"], february["last_day"], february["days"][28]), (2, "2024-02-29", 1))
        self.assertEqual(published.points("2024-02")[0][2], datetime(2024, 2, 1, 0, 5, tzinfo=UTC))

    def test_a_month_and_a_place_without_heat(self):
        published = self.publication([Observed(india(2025, 6, 30, 12)), Observed(india(2025, 8, 1, 12))], india(2025, 8, 2))
        published.build()
        july = published.month("2025-07")
        self.assertEqual((july["hotspots"], sum(july["days"]), july["dots"]["count"], july["state_files"]), (0, 0, 0, {}))
        self.assertEqual(published.points("2025-07"), [])
        self.assertEqual(published.month("2025-08")["states"], [["90", 1, 0, 0], ["91", 0, 0, 0]])

    def test_hotspots_without_a_place_stay_in_the_total(self):
        published = self.publication([
            Observed(india(2025, 3, 5), state=None, district=None), Observed(india(2025, 3, 5), district=None),
            Observed(india(2025, 3, 6)), Observed(india(2025, 3, 6), tree=False, district="902"),
        ], india(2025, 4, 1, 9))
        published.build()
        march = published.month("2025-03")
        self.assertEqual((march["hotspots"], march["states"][0], march["no_state"]), (3, ["90", 2, 1, 0], [1, 0, 0]))
        table = list(csv.DictReader(io.StringIO((published.root / march["counts_file"]["path"]).read_text())))
        self.assertEqual([(row["day_in_india"], row["state"], row["district"], row["hotspots_in_forest_or_tree_cover"],
                           row["hotspots_on_other_land"]) for row in table], [
            ("2025-03-05", "Demo State", "", "1", "0"), ("2025-03-05", "", "", "1", "0"),
            ("2025-03-06", "Demo State", "Demo North", "1", "0"), ("2025-03-06", "Demo State", "Demo South", "0", "1")])

    def test_other_land_has_no_position_in_any_file(self):
        published = self.publication([
            Observed(india(2025, 3, 5), lon=77.12345, lat=19.98765, tree=False), Observed(india(2025, 3, 5), lon=80.25, lat=22.75),
        ], india(2025, 4, 1, 9))
        published.build()
        march = published.month("2025-03")
        self.assertEqual(list(read_json(published.root / march["boxes"])), ["80_22"])
        picture = np.asarray(Image.open(published.root / march["dots"]["file"]))
        frame = dot_frame()
        self.assertEqual(np.argwhere(picture).tolist(), [[int(down(22.75)) - frame["top"], int(across(80.25)) - frame["left"]]])
        for path in (published.root / "o").rglob("*"):
            if path.is_file():
                self.assertNotIn(b"77.12", path.read_bytes())
                self.assertNotIn(b"1234", path.read_bytes() if path.suffix != ".png" else b"")

    def test_large_fires_have_one_month_each(self):
        fire = "IN-2025-" + "A" * 26
        published = self.publication([Observed(india(2025, 3, 5)), Observed(india(2025, 4, 1))], india(2025, 5, 2), [
            (fire, india(2025, 3, 28), india(2025, 4, 1, 1), 90, 901, "large"),
            (fire[:-1] + "B", india(2025, 3, 1), india(2025, 3, 31, 23, 59), 90, 902, "large"),
            (fire[:-1] + "C", india(2025, 3, 1), india(2025, 3, 2), None, None, "large"),
            (fire[:-1] + "D", india(2025, 3, 1), india(2025, 3, 2), 90, 901, "tracked"),
        ])
        published.build()
        found = {}
        for month in ("2025-03", "2025-04"):
            summary = published.month(month)
            files = [read_json(published.root / path) for path in summary["state_files"].values()]
            found[month] = [row[0][-1] for file in files for row in file["fires"]]
            self.assertEqual(summary["large_fires"], len(found[month]))
            self.assertEqual(sum(summary["large_days"]), len(found[month]))
        self.assertEqual(found, {"2025-03": ["B", "C"], "2025-04": ["A"]})
        march = published.month("2025-03")
        self.assertEqual((march["states"][0][3], march["no_state"][2]), (1, 1))
        # The district has a large fire but no hotspot of its own in the month.
        self.assertEqual(read_json(published.root / march["state_files"]["90"])["districts"][1][:4], ["902", 0, 0, 1])

    def test_only_a_changed_month_is_built_again(self):
        first = [Observed(india(2025, 2, 5)), Observed(india(2025, 3, 5)), Observed(india(2025, 4, 5))]
        published = self.publication(first, india(2025, 5, 1, 9))
        self.assertEqual(published.build(), (["2025-05", "2025-04", "2025-03", "2025-02"], 0))
        self.assertEqual(published.build(), ([], 0))
        before = published.index()
        published.observe([*first, Observed(india(2025, 3, 30, 23, 30), district="902")])
        self.assertEqual(published.build(), ([], 0), "a month built minutes ago waits")
        with patch("publication_months.MAP_AGAIN", -DAY):
            self.assertEqual(published.build(), (["2025-03"], 0))
        after = published.index()
        self.assertEqual({month for month in after if after[month] != before[month]}, {"2025-03"})
        self.assertEqual(after["2025-03"]["hotspots"], 2)
        self.assertGreater(MAP_AGAIN, timedelta(0))

    def test_the_time_limit_stops_between_months_and_the_next_run_goes_on(self):
        published = self.publication([Observed(india(2025, month, 5)) for month in (2, 3, 4)], india(2025, 4, 6))
        with patch("publication_months.time.monotonic", side_effect=[0, 1, 100, 100, 100]):
            self.assertEqual(published.build(seconds=60), (["2025-04"], 2))
        self.assertEqual(list(published.index()), ["2025-04"])
        self.assertEqual(published.build(), (["2025-03", "2025-02"], 0))

    def test_a_failed_month_keeps_its_files_and_does_not_stop_the_others(self):
        published = self.publication([Observed(india(2025, 2, 5)), Observed(india(2025, 3, 5))], india(2025, 3, 6))
        published.build()
        before = published.index()
        with closing(sqlite3.connect(published.cache)) as cache, cache:
            cache.execute("UPDATE daily SET eligible = 7, all_land = 7 WHERE local_day = '2025-02-05'")
        changed = {**PLACES, "state/92": {"name": "New State", "lgd_code": "92", "url": "/places/new-state-92"}}
        with patch("publication_months.MAP_AGAIN", -DAY):
            self.assertEqual(published.build(places=changed), (["2025-03"], 0))
        self.assertEqual(published.index()["2025-02"], before["2025-02"])
        self.assertNotEqual(published.index()["2025-03"], before["2025-03"])

    def test_old_files_go_when_no_version_shows_them(self):
        published = self.publication([Observed(india(2025, 2, 5))], india(2025, 3, 1, 9))
        published.build()
        old = published.months.current()
        published.observe([Observed(india(2025, 2, 5)), Observed(india(2025, 2, 6))])
        with patch("publication_months.MAP_AGAIN", -DAY):
            published.build()
        kept = published.months.prune({old["2025-02"]})
        self.assertIn(published.month("2025-02")["dots"]["file"], kept)
        self.assertTrue((published.months.folder / f'{old["2025-02"]}.json').is_file())
        published.months.prune(set())
        self.assertFalse((published.months.folder / f'{old["2025-02"]}.json').is_file())
        self.assertEqual(published.month("2025-02")["hotspots"], 2)


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class MonthsPublicationIntegration(unittest.TestCase):
    @staticmethod
    def clean():
        with database() as db:
            db.execute("DELETE FROM detections WHERE source_key LIKE 'past-month-%'")

    def test_the_update_shows_finished_months_and_leaves_the_work_for_later(self):
        self.addCleanup(self.clean)
        cutoff = datetime(2024, 4, 3, 12, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as plain, database() as db:
            root = Path(tmp)
            threshold(db, "past-months")
            db.execute("SELECT ensure_detection_partition(day) FROM unnest(%s::date[]) day",
                       ([date(2024, month, 1) for month in (2, 3, 4)],))
            # The last two stand on both sides of the start of April in India.
            for key, stamp in (("leap", india(2024, 2, 29, 12)), ("march", india(2024, 3, 31, 23, 59)), ("april", india(2024, 4, 1))):
                insert(db, f"past-month-{key}", stamp, 79, 21, 80)

            def run(minutes, months, folder=root):
                version = folder / "v" / publish(db, folder, cutoff + timedelta(minutes=minutes), MASK, POLICY, keep=2,
                                                 map_months=months, ogc_url="https://gis.example.test/published/ogc")
                return version, read_json(folder / "latest.json")

            def rows(version):
                return {row["month"]: row["hotspots"] for row in read_json(asset(version, "months/index.json"))["months"]}

            version, pointer = run(0, None, Path(plain))
            self.assertNotIn("months", pointer)
            downloads = read_json(Path(plain) / pointer["downloads"])
            self.assertEqual({name[:15] for name in downloads if name.startswith("monthly/")},
                             {"monthly/2024-02", "monthly/2024-03", "monthly/2024-04"})

            months = Months(root)
            version, pointer = run(0, months)
            self.assertEqual(rows(version), {})
            self.assertFalse([name for name in read_json(root / pointer["downloads"]) if name.startswith("monthly/")])
            built, left = months.refresh(600)
            self.assertEqual((built, left), (["2024-04", "2024-03", "2024-02", "2024-04 download", "2024-03 download",
                                              "2024-02 download"], 0))

            version, pointer = run(5, months)
            self.assertEqual(rows(version), {"2024-02": 1, "2024-03": 1, "2024-04": 1})
            index = read_json(root / pointer["months"])
            self.assertEqual(index["download_days"], {"2024-04": "2024-04-02"})
            self.assertEqual([row["until"] is None for row in index["months"]], [True, True, False])
            later = read_json(root / pointer["downloads"])
            for name in ("points.csv", "aggregates.csv"):
                # A finished download is the same file as before.
                self.assertEqual(later[f"monthly/2024-03/{name}"], downloads[f"monthly/2024-03/{name}"])
            self.assertFalse([name for name in read_json(version / "manifest.json")["files"] if "last-day" in name])
            self.assertEqual(months.refresh(600), ([], 0))

            # Late data for March appears in the downloads of a day at once and in the month after its turn.
            insert(db, "past-month-late", india(2024, 3, 10, 12), 80, 22, 80)
            version, _ = run(10, months)
            self.assertEqual(rows(version)["2024-03"], 1)
            old = read_json(root / read_json(root / pointer["months"])["months"][1]["file"])
            with patch("publication_months.MAP_AGAIN", -DAY), patch("publish_fire_map.DOWNLOADS_AGAIN", -DAY):
                version, _ = run(15, months)
                self.assertEqual(months.refresh(600), (["2024-03", "2024-03 download"], 0))
            version, _ = run(20, months)
            self.assertEqual(rows(version), {"2024-02": 1, "2024-03": 2, "2024-04": 1})

            start = time.time()
            for elapsed in (0, 700, 5000, 6000):
                with patch("publish_fire_map.time.time", return_value=start + elapsed):
                    prune(root, version.name, 1)
            self.assertFalse((root / old["counts_file"]["path"]).exists())
            for row in read_json(asset(version, "months/index.json"))["months"]:
                month = read_json(root / row["file"])
                for path in (month["dots"]["file"], month["boxes"], month["counts_file"]["path"], *month["state_files"].values()):
                    self.assertTrue((root / path).is_file(), path)


if __name__ == "__main__":
    unittest.main()
