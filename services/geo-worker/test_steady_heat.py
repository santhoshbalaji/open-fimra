"""Synthetic checks for places that are hot in most months."""

import os
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from shapely import box, transform

from steady_heat import ARCHIVE_START, FILE, GRID, SteadyPlaces, cell_days, steady_cells, steady_places


def cells_near(lon, lat, reach=1):
    x, y = (int(value // 500) for value in GRID.transform(lon, lat))
    return [[x + dx, y + dy] for dx in range(-reach, reach + 1) for dy in range(-reach, reach + 1)]


def month_days(months, per_month):
    first = np.datetime64(ARCHIVE_START, "M")
    return [int((np.datetime64(first + month, "D") - np.datetime64(ARCHIVE_START)).astype(int)) + day
            for month in months for day in range(per_month)]


def found(days, lon=78.0, lat=22.0):
    return steady_cells(cell_days(np.full(len(days), lon), np.full(len(days), lat), np.array(days)))


class SteadyHeatTests(unittest.TestCase):
    def test_rule_needs_many_days_many_months_and_the_wet_season(self):
        self.assertEqual(found([]), [])
        centre = cells_near(78.0, 22.0, reach=0)
        self.assertEqual(found(month_days(range(12), 3)), centre)
        self.assertEqual(found(month_days(range(12), 3), lon=-70.0, lat=-20.0), cells_near(-70.0, -20.0, reach=0))
        # Too few days, too few months, and two years of dry-season burning.
        self.assertEqual(found(month_days(range(12), 2)), [])
        self.assertEqual(found(month_days(range(11), 5)), [])
        dry = [month for month in range(24) if month % 12 + 1 not in (7, 8, 9, 10)]
        self.assertEqual(found(month_days(dry, 5)), [])
        # Repeated hotspots on the same day count once.
        self.assertEqual(found(month_days(range(12), 2) * 4), [])

    def test_neighbouring_cells_share_their_days(self):
        x, y = cells_near(78.0, 22.0, reach=0)[0]
        days = month_days(range(12), 4)
        east = np.array([x * 500 + 250, x * 500 + 750] * (len(days) // 2))
        lon, lat = GRID.transform(east, np.full(len(days), y * 500 + 250), direction="INVERSE")
        self.assertEqual(steady_cells(cell_days(lon, lat, np.array(days))), [[x, y], [x + 1, y]])

    def test_half_of_the_outline_must_be_steady(self):
        x, y = cells_near(78.0, 22.0, reach=0)[0]
        places = SteadyPlaces([[x, y]])

        def outline(width):
            return transform(box(x * 500, y * 500, x * 500 + width, y * 500 + 500),
                             lambda e, n: GRID.transform(e, n, direction="INVERSE"), interleaved=False)

        self.assertTrue(places.holds(outline(900)))
        self.assertFalse(places.holds(outline(1100)))
        self.assertTrue(places.holds_points([(78.0, 22.0), (79.0, 22.0)]))
        self.assertFalse(places.holds_points([(78.0, 22.0), (79.0, 22.0), (80.0, 22.0)]))
        self.assertFalse(SteadyPlaces([]).holds(outline(500)))
        self.assertEqual(places.holds_each([outline(500), outline(5000)]).tolist(), [True, False])


@unittest.skipUnless(os.environ.get("FIMRA_PUBLISHER_TEST"), "requires the disposable publisher database")
class SteadyHeatIntegration(unittest.TestCase):
    def test_catalogue_is_rebuilt_only_when_the_month_changes(self):
        from test_publish_fire_map import database, insert

        with tempfile.TemporaryDirectory() as temp, database() as db, db.transaction(force_rollback=True):
            work = Path(temp)
            for day in month_days(range(12), 3):
                stamp = datetime.fromordinal(ARCHIVE_START.toordinal() + day).replace(tzinfo=UTC, hour=8)
                db.execute("SELECT ensure_detection_partition(%s)", (stamp.date(),))
                insert(db, f"steady-{day}", stamp, 78.0, 22.0)
                insert(db, f"steady-other-{day}", stamp, 79.0, 22.0, source="cdse", product="SLSTR_S3A_FRP")
            self.assertEqual(steady_places(db, work, datetime(2024, 12, 31, tzinfo=UTC)).count, 0)
            db.execute("DELETE FROM detections WHERE source_key = %s", ("steady-0",))
            places = steady_places(db, work, datetime(2025, 1, 1, tzinfo=UTC))
            self.assertEqual(places.count, 1)
            self.assertTrue(places.holds_points([(78.0, 22.0)]))
            saved = (work / FILE).read_bytes()
            db.execute("DELETE FROM detections WHERE source_key LIKE 'steady-%%'")
            again = steady_places(db, work, datetime(2025, 1, 31, 23, tzinfo=UTC))
            self.assertEqual((again.digest, (work / FILE).read_bytes()), (places.digest, saved))


if __name__ == "__main__":
    unittest.main()
