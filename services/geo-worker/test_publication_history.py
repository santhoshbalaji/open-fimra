"""Park counts and history tiles use the same public observations as calendar months."""

import os
import tempfile
import unittest
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import shapely
from pyproj import Transformer

from publication_area_cache import DAY
from publication_areas import AreaFiles
from publication_files import read_json
from publication_history import INDEX as HISTORY_INDEX, History, longitude_steps, season_info
from publication_months import instants
from publication_objects import ObjectStore
from publication_parks import INDEX as PARKS_INDEX, Parks
from test_publication_months import Observed, Publication, india

if os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test":
    from publication_months import Months
    from publish_fire_map import after_update, publish
    from test_publish_fire_map import MASK, POLICY, database, insert, threshold


def example_park():
    project = Transformer.from_crs(4326, 7755, always_xy=True)
    outline = shapely.transform(shapely.box(79.4, 21.4, 79.6, 21.6), project.transform, interleaved=False)
    return Parks({"schema_version": 1, "parks": [{
        "slug": "example", "name": "Example Park", "aliases": ["Example"], "kind": "both",
        "states": ["90"], "districts": ["901"], "outline_kind": "national park", "wkb": outline.wkb_hex,
    }]})


class ViewerDataTests(unittest.TestCase):
    def test_history_and_parks_follow_the_public_months(self):
        first = [
            Observed(india(2025, 2, 4), lon=79.5, lat=21.5),
            Observed(india(2025, 2, 5), lon=79.5001, lat=21.5001),
            Observed(india(2025, 2, 6), lon=79.65, lat=21.52),
            Observed(india(2025, 2, 6), lon=79.51, lat=21.5, tree=False),
            Observed(india(2025, 2, 7), lon=80.1, lat=21.5),
            Observed(india(2025, 2, 7), lon=80.99999, lat=21.99999),
            Observed(india(2025, 3, 2, 18), lon=79.5, lat=21.5),
            Observed(india(2025, 3, 3, 10), lon=79.65, lat=21.52),
            Observed(india(2025, 3, 3, 10), lon=79.51, lat=21.5, tree=False),
        ]
        now = india(2025, 3, 3, 12)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release = Publication(root, first, now)
            release.build()
            history, parks = History(root), example_park()
            months = release.months.index({})["months"]
            history.prepare(months, release.days, parks, True, now, 60)
            self.assertEqual(list(history.state(parks.identity)[2]), ["2025-03"])
            history.prepare(months, release.days, parks, True, now, 60)
            state = history.ready(months, now, parks, True)
            self.assertEqual(list(state[0]), ["2025-02"])
            end_tile = read_json(root / state[1]["80_21"]["path"])
            self.assertEqual(end_tile["cells"][-1], [224 * longitude_steps(21) - 1, 0, 1])
            tile = read_json(root / state[1]["79_21"]["path"])
            self.assertEqual(sorted(row[2] for row in tile["cells"]), [1, 2])
            self.assertEqual(tile["months"], ["2025-02"])
            self.assertLess(state[1]["79_21"]["gzip_bytes"], 250_000)

            with tempfile.TemporaryDirectory(dir=root) as stage:
                store = ObjectStore(root, Path(stage))
                output = AreaFiles(store, None, {})
                parks.write(output, [path for day, path in release.days.items() if day >= "2025-02-24"], now, state[2])
                history.write(output, state, {}, now)
                store.commit()
            index = read_json(root / output.files[PARKS_INDEX]["path"])
            index_history = read_json(root / output.files[HISTORY_INDEX]["path"])
            self.assertEqual(index_history["months"], ["2025-02"])
            self.assertEqual(index_history["tiles"]["79_21"], output.files["history/79_21.json"]["path"])
            self.assertEqual(index["parks"][0]["districts"], ["901"])
            detail = read_json(root / index["parks"][0]["file"])
            self.assertEqual(detail["last_24h"], [1, 1, 1])
            self.assertEqual(detail["last_7d"], [1, 1, 1])
            self.assertEqual(detail["months"]["2025-02"], [2, 1, 1])
            self.assertEqual(detail["season_to_date"], [3, 2, 2])
            self.assertEqual(set(detail), {"schema_version", "slug", "counted_area", "last_24h", "last_7d",
                                           "season_to_date", "seasons", "months"})
            self.assertNotIn("counted_area", index["parks"][0])
            project = Transformer.from_crs(4326, 7755, always_xy=True)
            inside = near = 0
            for lon, lat, *_ in release.points("2025-02"):
                distance = parks.inside[0].distance(shapely.Point(*project.transform(lon, lat)))
                inside += distance == 0
                near += 0 < distance <= 10_000
            self.assertEqual(detail["months"]["2025-02"][:2], [inside, near])

            before = state[1].copy()
            release.observe(first + [Observed(india(2025, 2, 8), lon=79.5, lat=21.5)])
            with patch("publication_months.MAP_AGAIN", -DAY):
                release.build()
            months = release.months.index({})["months"]
            self.assertEqual(history.ready(months, now, parks, True)[0], {})
            with patch.object(history, "update_tile", wraps=history.update_tile) as update:
                # A regular update of other-land or live month metadata can come first.
                history.prepare(months, release.days, parks, True, now, 60)
                history.prepare(months, release.days, parks, True, now, 60)
                self.assertEqual([call.args[-1] for call in update.call_args_list], ["79_21"])
            state = history.ready(months, now, parks, True)
            self.assertEqual(state[2]["2025-02"]["counts"], [[3, 1, 1]])
            self.assertEqual(state[1]["80_21"], before["80_21"])
            self.assertNotEqual(state[1]["79_21"], before["79_21"])
            self.assertEqual(history.tile_objects(), {row["path"] for row in state[1].values()})

    def test_missing_month_prevents_a_complete_season(self):
        start, _ = instants("2024-11")
        _, stop = instants("2025-06")
        cutoff = datetime(2025, 8, 1, tzinfo=UTC)
        archive = {date(2024, 11, 1): [("NOAA-20", start, stop)]}
        months = [f"2024-{n}" for n in (11, 12)] + [f"2025-0{n}" for n in range(1, 7)]
        self.assertTrue(season_info(archive, cutoff, months)[0]["complete"])
        self.assertFalse(season_info(archive, cutoff, [month for month in months if month != "2025-03"])[0]["complete"])


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class ViewerPublicationIntegration(unittest.TestCase):
    @staticmethod
    def clean(db):
        db.execute("DELETE FROM detections WHERE source_key LIKE 'viewer-parks-%'")

    def test_archive_promotes_through_the_pointer_and_each_feature_can_be_disabled(self):
        cutoff = datetime(2024, 3, 2, 12, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as folder, database() as db:
            root = Path(folder)
            parks = example_park()
            months = Months(root)
            threshold(db, "viewer-parks")
            try:
                db.execute("SELECT ensure_detection_partition(day) FROM unnest(%s::date[]) day",
                           ([date(2024, 2, 1), date(2024, 3, 1)],))
                insert(db, "viewer-parks-inside", india(2024, 2, 29, 12), 79.5, 21.5, 80)
                insert(db, "viewer-parks-near", india(2024, 3, 2, 11), 79.65, 21.5, 80)
                insert(db, "viewer-parks-other", india(2024, 3, 2, 11), 79.51, 21.5, 15)

                def run(minutes, parks=None, history=False):
                    publish(db, root, cutoff + timedelta(minutes=minutes), MASK, POLICY, keep=3,
                            map_months=months, parks=parks, seen_before=history)
                    return read_json(root / "latest.json")

                pointer = run(0, parks, True)
                self.assertEqual(read_json(root / pointer["seen_before"])["months"], [])
                self.assertEqual(read_json(root / pointer["parks"])["month_coverage"], {})
                for _ in range(2):
                    after_update(months, None, 60, parks, True)
                pointer = run(5, parks, True)
                index = read_json(root / pointer["parks"])
                detail = read_json(root / index["parks"][0]["file"])
                self.assertEqual(detail["months"]["2024-02"], [1, 0, 0])
                self.assertEqual(detail["last_24h"], [0, 1, 1])
                self.assertEqual(read_json(root / pointer["seen_before"])["months"], ["2024-02"])
                rights = read_json(root / pointer["rights"])
                self.assertIn("openstreetmap", rights["datasets"]["parks"])
                self.assertIn("Open Database License", next(row["terms"] for row in rights["upstream"]
                                                            if row["id"] == "openstreetmap"))
                after = run(10)
                self.assertNotIn("parks", after)
                self.assertNotIn("seen_before", after)
                self.assertTrue((root / pointer["parks"]).is_file())
                self.assertEqual(pointer["points_24h"], after["points_24h"])
            finally:
                self.clean(db)


if __name__ == "__main__":
    unittest.main()
