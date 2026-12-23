"""Small synthetic imagery fixtures. No access to the imagery mirror."""

import hashlib
import io
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
from osgeo import gdal
from PIL import Image
from shapely import STRtree, box

from context_raster import spatial_reference
from publication_crops import crop_publication, prune_crop_pool, windows
from publication_event_inputs import CANDIDATE_ROWS
from publication_events import EventObjects, event_rows
from publication_files import read_json
from publication_optical import (BANDS, HEIGHT, SENTINEL, WIDTH, Grid, OpticalSource, OpticalTimeout, OpticalUnavailable,
                                 aligned_window)
from steady_heat import SteadyPlaces
from test_publication_events import event_query_fixture, identity, summary
from test_steady_heat import cells_near

NOW = datetime(2026, 6, 1, tzinfo=UTC)
BOUNDS = (78.12, 21.12, 78.13, 21.13)
GRID = Grid.around(BOUNDS)
EVENT = {"id": "fixture", "first_seen": "2026-05-04T00:00:00Z", "last_seen": "2026-05-08T00:00:00Z"}
OPTIONS = 1 << 20, 1 << 16, 4


def scene(name, day):
    stamp = f"2026-05-{day:02}T05:00:00Z"
    return ({"collection": SENTINEL, "item_id": name, "acquired_at": stamp, "processing_baseline": "05.11"}, name)


def remote_scenes(scenes, quality):
    """Replace the remote catalogue and rasters. Record which scenes were scored."""
    scored = []

    def score(self, item, grid):
        scored.append(item)
        if isinstance(quality.get(item), Exception):
            raise quality[item]
        return quality.get(item, 1)

    def listed(self, grid, window):
        return [row for row in scenes if window[0] <= datetime.fromisoformat(row[0]["acquired_at"]) <= window[1]]

    return scored, patch.multiple(OpticalSource, scenes=listed, quality=score, pictures=lambda self, item, grid: {
        "natural": f"natural {item}".encode(), "heat": f"heat {item}".encode()})


class OpticalTests(unittest.TestCase):
    def test_frame_surrounds_small_fires_and_stays_while_the_fire_fits(self):
        west, south, east, north = GRID.bounds
        self.assertAlmostEqual((north - south) * 111_320, 5000 * HEIGHT / WIDTH, delta=1)
        self.assertTrue(GRID.holds(BOUNDS))
        self.assertTrue(GRID.holds((78.115, 21.12, 78.135, 21.13)))
        self.assertFalse(GRID.holds((78.09, 21.12, 78.13, 21.13)))
        self.assertTrue(Grid.around((78, 21, 78.2, 21.1)).holds((78, 21, 78.2, 21.1)))
        self.assertIsNone(Grid.around((78, 21, 78.3, 21.1)))

    def test_windows_quality_and_pictures(self):
        raster = gdal.GetDriverByName("MEM").Create("", 40, 40, 1, gdal.GDT_UInt16)
        west, south, east, north = GRID.bounds
        raster.SetGeoTransform((west, (east - west) / 40, 0, north, 0, (south - north) / 40))
        raster.SetSpatialRef(spatial_reference(4326))
        classes = np.full((40, 40), 4, dtype=np.uint16)
        classes[:, :10] = 9
        raster.GetRasterBand(1).WriteArray(classes)
        aligned = aligned_window(raster, GRID, "near")
        self.assertEqual(aligned.shape, (HEIGHT, WIDTH))
        self.assertAlmostEqual((aligned == 9).mean(), .25)

        def read(dark):
            bands = {band: np.full(aligned.shape, .10, np.float32) for band in BANDS}
            bands["blue"][:, ::2] = dark
            return patch.object(OpticalSource, "window", side_effect=lambda item, key, grid:
                                aligned.astype(np.uint8) if key == "scl" else bands[key])

        source = OpticalSource(0)
        with read(.03):
            self.assertEqual(source.quality(None, GRID), .75)
            pictures = source.pictures(None, GRID)
        # Haze brightens the darkest ground, so a clear scene class is not enough.
        with read(.09):
            self.assertAlmostEqual(source.quality(None, GRID), .45, 3)
        self.assertEqual(set(pictures), {"natural", "heat"})
        image = Image.open(io.BytesIO(pictures["heat"]))
        self.assertEqual((image.format, image.size, image.mode), ("WEBP", (WIDTH, HEIGHT), "RGB"))

    def test_periods_do_not_overlap(self):
        first, last = datetime(2026, 5, 4, tzinfo=UTC), datetime(2026, 5, 8, tzinfo=UTC)
        spans = windows(first, last, NOW)
        self.assertLess(spans["before"][1], spans["during"][0])
        self.assertEqual(spans["during"][1], spans["after"][0])
        # An active fire has no picture from after it.
        self.assertGreater(*windows(first, last, last + timedelta(hours=1))["after"])

    def test_budget_deduplication_and_shared_revision_retention(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            versions, stage = root / "v", root / "stage"
            versions.mkdir()
            stage.mkdir()
            image = b"synthetic picture"
            file = hashlib.sha256(image).hexdigest() + ".webp"
            crop = {"before": {"pictures": {"natural": file, "heat": file}}}
            with crop_publication(root, NOW, (4096, 2048, 2)) as storage:
                manifest = storage.save(GRID, crop, {file: image})
                self.assertEqual(manifest, storage.save(GRID, crop, {}))
                objects = EventObjects(versions, stage)
                first = objects.add({"event/summary.json": b"first"}, storage.publication_assets("event", manifest)[0])
                second = objects.add({"event/summary.json": b"second"}, storage.publication_assets("event", manifest)[0])
                objects.commit()
                self.assertEqual((storage.pool / file).stat().st_nlink, 3)
                (versions / first / "events/event/imagery" / file).unlink()
                count, used = prune_crop_pool(root)
                self.assertEqual(count, 2)
                self.assertEqual(used, storage.used)
                storage.health(count, used)
                self.assertEqual(read_json(root / "imagery-health.json")["bytes"], used)
                (versions / second / "events/event/imagery" / file).unlink()
                self.assertEqual(prune_crop_pool(root)[0], 1)
            with crop_publication(root, NOW, (1, 2048, 2)) as storage:
                self.assertIsNone(storage.save(GRID, crop, {file: image}))
                self.assertEqual(storage.stats["budget_skips"], 1)
            with crop_publication(root, NOW, (4096, 1, 2)) as storage:
                self.assertIsNone(storage.save(GRID, crop, {file: image}))
                self.assertEqual(storage.stats["event_cap_skips"], 1)

    def test_chooses_clear_scenes_closest_to_the_fire(self):
        scenes = [scene("old", 1), scene("eve", 3), scene("early", 5), scene("late", 7),
                  scene("cloudy", 9), scene("broken", 10), scene("clear", 12), scene("distant", 20)]
        quality = {"late": .5, "early": .3, "cloudy": .2, "broken": OpticalUnavailable()}
        scored, remote = remote_scenes(scenes, quality)
        with tempfile.TemporaryDirectory() as directory, crop_publication(Path(directory), NOW, OPTIONS) as storage, remote:
            name = storage.update(EVENT, BOUNDS, None, ("state", 0))
            manifest = read_json(storage.pool / name)
            self.assertEqual({period: crop["item_id"] for period, crop in manifest["crops"].items()},
                             {"before": "eve", "during": "late", "after": "clear"})
            self.assertEqual(scored, ["eve", "late", "early", "cloudy", "broken", "clear"])
            self.assertEqual(manifest["schema_version"], 2)
            heat = manifest["crops"]["during"]["pictures"]["heat"]
            self.assertEqual((storage.pool / heat).read_bytes(), b"heat late")
            # Clear pictures stay. Only a newer picture of the fire itself is still worth reading.
            scored.clear()
            self.assertEqual(storage.update(EVENT, BOUNDS, name, ("state", 0)), name)
            self.assertEqual(scored, [])

    def test_active_fire_takes_the_newest_picture_and_moves_with_its_dates(self):
        event = dict(EVENT, last_seen="2026-05-06T00:00:00Z")
        scenes = [scene("eve", 3), scene("early", 5)]
        with tempfile.TemporaryDirectory() as directory, crop_publication(Path(directory), NOW, OPTIONS) as storage:
            with remote_scenes(scenes, {})[1]:
                first = storage.update(event, BOUNDS, None, ("state", 0))
            with remote_scenes([*scenes, scene("late", 7)], {"late": .85})[1]:
                second = storage.update(EVENT, BOUNDS, first, ("next", 0))
            self.assertEqual(read_json(storage.pool / second)["crops"]["during"]["item_id"], "late")
            with patch("publication_crops.OpticalSource") as source:
                self.assertEqual(storage.update(EVENT, BOUNDS, second, None), second)
                # An earlier start leaves a picture that no longer shows the time before the fire.
                moved = storage.update(dict(EVENT, first_seen="2026-05-02T00:00:00Z"), BOUNDS, second, None)
                self.assertEqual(set(read_json(storage.pool / moved)["crops"]), {"during"})
                self.assertIsNone(storage.update(EVENT, (78.05, *BOUNDS[1:]), second, None))
                source.assert_not_called()

    def test_interrupted_search_reads_the_same_scenes_again(self):
        with tempfile.TemporaryDirectory() as directory:
            row = {"event_id": "fixture", "footprint_key": "fixture", "summary": EVENT}
            with crop_publication(Path(directory), NOW, OPTIONS) as storage:
                due = storage.due(row)
                self.assertEqual((due[1], storage.remaining), (0, 3))
                with remote_scenes([scene("eve", 3)], {"eve": OpticalTimeout()})[1]:
                    self.assertIsNone(storage.update(EVENT, BOUNDS, None, due))
                self.assertEqual(storage.stats["timeouts"], 1)
            with crop_publication(Path(directory), NOW + timedelta(hours=7), OPTIONS) as storage:
                due = storage.due(row)
                self.assertEqual(due[1], 0)
                storage.release("fixture", due)
                self.assertEqual(storage.remaining, 4)
            with crop_publication(Path(directory), NOW + timedelta(days=9), OPTIONS) as storage:
                self.assertIsNone(storage.due(row))

    def test_attaches_to_d2_large_events_and_honours_the_feature_gate(self):
        ids = [identity(i)[0] for i in range(3)]
        stamp = "2026-05-31T12:00:00Z"
        summaries = [summary(tier="large"), summary(tier="large", tree_cover_count=2), summary(tier="tracked")]
        rows = [dict(event_id=event_id, summary=dict(core, first_seen=stamp, last_seen=stamp), sequence=i,
                     merged_into=None, parameter_version="fixture", revision=1, reason="initial",
                     alias_footprint=None, footprint_key="fixture", has_meteosat=False, input_digest="fixture",
                     era5_weather=None, gfs_weather=None, recorded_at=NOW) for i, (event_id, core) in enumerate(zip(ids, summaries))]
        details = dict(history=[], progression=None, passes=[], first_footprint=None)
        db = MagicMock()
        scored, remote = remote_scenes([scene("eve", 24)], {})

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            versions, stage = root / "v", root / "stage"
            versions.mkdir()
            stage.mkdir()
            objects = EventObjects(versions, stage)

            def run(crops=None, prior=None, **options):
                event_query_fixture(db, rows)
                result = event_rows(db, prior or {}, box(78, 21, 79, 22), STRtree([]), None,
                                    objects, NOW, None, NOW.year, crops=crops, **options)
                objects.commit()
                return result[0], {"current": result[1], **result[8]}

            def detail(event_id, public):
                return read_json(versions / public[event_id] / "events" / event_id / "summary.json")["dossier"]

            with (
                crop_publication(root, NOW, OPTIONS) as storage,
                patch.multiple("publication_events", read_context=lambda *_, **__: {}, member_keys=lambda *_: {},
                               read_detail_rows=lambda _, ids: dict.fromkeys(ids, details),
                               read_footprints=lambda *_: {"fixture": box(*BOUNDS).wkb}),
                remote,
            ):
                public, prior = run(storage)
                self.assertEqual(set(public), {ids[0], ids[2]})
                self.assertEqual(scored, ["eve"])
                self.assertEqual(storage.eligible, {"2026": 1})
                imagery = detail(ids[0], public)["optical_imagery"]
                self.assertTrue((versions / public[ids[0]] / "events" / ids[0] / imagery).is_file())
                self.assertNotIn("optical_imagery", detail(ids[2], public))
                db.reset_mock()
                public, _ = run(prior=prior)
                self.assertNotIn("optical_imagery", detail(ids[0], public))
                reads = [call.args[1][0] for call in db.execute.call_args_list if call.args[0] == CANDIDATE_ROWS]
                self.assertEqual(reads, [[ids[0]]])
                self.assertEqual(scored, ["eve"])
                # A place that is hot all year gets no pictures and leaves its slot to another fire.
                public, prior = run(storage, steady=SteadyPlaces(cells_near(78.125, 21.125, reach=3)), policy="steady")
                self.assertEqual(detail(ids[0], public).get("optical_imagery"), None)
                self.assertEqual((storage.remaining, scored), (3, ["eve"]))
