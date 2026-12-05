"""Small synthetic imagery fixtures. No access to the imagery mirrors."""

import hashlib
import io
import json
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
from publication_event_inputs import CANDIDATE_ROWS
from publication_crops import crop_publication, prune_crop_pool
from publication_events import EventObjects, event_rows
from publication_files import read_json
from publication_optical import LANDSAT, SENTINEL, Grid, OpticalSource, Sample, aligned_window, burn_scar, qa_mask, webp
from test_publication_events import event_query_fixture, identity, summary

NOW = datetime(2026, 6, 1, tzinfo=UTC)
GRID = Grid((78.12, 21.12, 78.13, 21.13), 12, 12)


class OpticalTests(unittest.TestCase):
    def test_windows_and_alpha(self):
        raster = gdal.GetDriverByName("MEM").Create("", 24, 24, 1, gdal.GDT_UInt16)
        west, dx, _, north, _, dy = GRID.transform
        raster.SetGeoTransform((west - dx * 6, dx, 0, north - dy * 6, 0, dy))
        raster.SetSpatialRef(spatial_reference(4326))
        input_data = np.zeros((24, 24), dtype=np.uint16)
        input_data[6:18, 6:18] = 4
        input_data[9, 9] = 8
        raster.GetRasterBand(1).WriteArray(input_data)
        scl = aligned_window(raster, GRID).astype(np.uint16)
        np.testing.assert_array_equal(scl, input_data[6:18, 6:18])

        qa = np.zeros_like(scl)
        qa[3, 3] = 1 << 4
        qa[10, 9] = 1 << 7
        clear, water = qa_mask(LANDSAT, qa)
        self.assertEqual(np.count_nonzero(~clear), 9)
        self.assertEqual(np.count_nonzero(water), 1)

        item = {"collection": SENTINEL}
        reflectances = {key: np.full(scl.shape, .08, np.float32) for key in ("red", "green", "blue")}
        reflectances["blue"][9, 9] = .18
        values = {**reflectances, "scl": scl}
        with patch.object(OpticalSource, "window", side_effect=lambda item, key, grid, **kw: values[key]):
            sample = OpticalSource(0).sample(item, GRID, "2026-06-01T00:00:00Z")
        self.assertEqual(np.count_nonzero(~sample.clear), 10)
        encoded = Image.open(io.BytesIO(webp(sample)))
        self.assertEqual((encoded.format, encoded.size), ("WEBP", (12, 12)))
        self.assertEqual(np.count_nonzero(np.array(encoded)[:, :, 3] == 0), 10)

    def test_vector_uses_only_paired_pixels(self):
        before = np.full((12, 12), .60, np.float32)
        after = np.full_like(before, .56)
        after[2:8, 2:8] = .20
        after[8:11, 8:11] = np.nan
        overlap, output = burn_scar(before, after, GRID)
        self.assertEqual(overlap, .9375)
        vector = json.loads(output)
        self.assertEqual(vector["type"], "GeometryCollection")
        self.assertEqual(len(vector["geometries"]), 1)
        self.assertEqual(vector["geometries"][0]["type"], "Polygon")
        after[:6] = np.nan
        self.assertEqual(burn_scar(before, after, GRID), (None, None))

    def test_budget_deduplication_and_shared_revision_retention(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            versions, stage = root / "v", root / "stage"
            versions.mkdir()
            stage.mkdir()
            image = webp(Sample(np.full((3, 12, 12), .08), np.ones((12, 12), bool), np.ones((12, 12), bool), ""))
            file = hashlib.sha256(image).hexdigest() + ".webp"
            crop = {"before": {"file": file, "collection": SENTINEL}}
            with crop_publication(root, NOW, (4096, 2048, 2)) as storage:
                manifest = storage.save(GRID, crop, None, {file: image})
                self.assertEqual(manifest, storage.save(GRID, crop, None, {}))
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
                self.assertIsNone(storage.save(GRID, crop, None, {file: image}))
                self.assertEqual(storage.stats["budget_skips"], 1)
            with crop_publication(root, NOW, (4096, 1, 2)) as storage:
                self.assertIsNone(storage.save(GRID, crop, None, {file: image}))
                self.assertEqual(storage.stats["event_cap_skips"], 1)

    def test_keeps_existing_crop_until_window_or_extent_changes(self):
        event = {"id": "fixture", "first_seen": "2026-05-04T00:00:00Z", "last_seen": "2026-05-08T00:00:00Z"}
        bounds = (78.12, 21.12, 78.13, 21.13)
        with tempfile.TemporaryDirectory() as directory, crop_publication(Path(directory), NOW, (4096, 2048, 2)) as storage:
            grid = Grid.around(bounds)
            image = b"synthetic webp payload"
            file = storage.name(image, "webp")
            manifest = storage.save(grid, {"before": {
                "file": file, "collection": SENTINEL, "acquired_at": "2026-05-02T00:00:00Z",
            }}, None, {file: image})
            with patch("publication_crops.OpticalSource") as source:
                self.assertEqual(storage.update(event, bounds, manifest, None), manifest)
                self.assertEqual(storage.update(event, (78.1201, *bounds[1:]), manifest, None), manifest)
                self.assertIsNone(storage.update(event, (78.121, *bounds[1:]), manifest, None))
                self.assertIsNone(storage.update(dict(event, first_seen="2026-05-01T00:00:00Z"), bounds, manifest, None))
                source.assert_not_called()

    def test_selects_only_a_clearer_scene_on_the_same_grid(self):
        event = {"id": "fixture", "first_seen": "2026-05-04T00:00:00Z", "last_seen": "2026-05-08T00:00:00Z"}
        bounds = (78.12, 21.12, 78.13, 21.13)
        grid = Grid.around(bounds)
        rgb = np.full((3, grid.height, grid.width), .08, np.float32)

        def candidate(collection, grid, window, turn):
            if collection == LANDSAT or window[0] < NOW - timedelta(days=60):
                return []
            return [{"collection": SENTINEL, "id": f"synthetic-{turn}", "properties": {
                "s2:processing_baseline": "05.11", "datetime": "2026-05-15T00:00:00Z",
            }}]

        def sample(item, grid, read_at):
            mask = np.ones(rgb.shape[1:], dtype=bool)
            mask[:{"synthetic-0": 10, "synthetic-1": 14, "synthetic-2": 6}[item["id"]]] = False
            return Sample(rgb, mask, mask, read_at)

        with tempfile.TemporaryDirectory() as directory, crop_publication(Path(directory), NOW, (8192, 4096, 4)) as storage:
            with patch.object(OpticalSource, "candidates", side_effect=candidate), patch.object(OpticalSource, "sample", side_effect=sample):
                first = storage.update(event, bounds, None, ("state", 0))
                self.assertEqual(read_json(storage.pool / first)["crops"]["after"]["item_id"], "synthetic-0")
                self.assertEqual(storage.update(event, bounds, first, ("state", 1)), first)
                better = storage.update(event, bounds, first, ("state", 2))
                self.assertNotEqual(better, first)
                crop = read_json(storage.pool / better)["crops"]["after"]
                self.assertEqual(crop["item_id"], "synthetic-2")
                self.assertEqual(crop["sha256"], hashlib.sha256((storage.pool / crop["file"]).read_bytes()).hexdigest())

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
        scene = {"collection": SENTINEL, "id": "synthetic-pre", "properties": {
            "s2:processing_baseline": "05.11", "datetime": "2026-05-24T03:00:00Z",
        }}

        def sample(item, grid, read_at):
            mask = np.ones((grid.height, grid.width), dtype=bool)
            return Sample(np.full((3, grid.height, grid.width), .08), mask, mask, read_at)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            versions, stage = root / "v", root / "stage"
            versions.mkdir()
            stage.mkdir()
            objects = EventObjects(versions, stage)

            def run(crops=None, prior=None):
                event_query_fixture(db, rows)
                result = event_rows(db, prior or {}, box(78, 21, 79, 22), STRtree([]), None,
                                    objects, NOW, None, NOW.year, crops=crops)
                objects.commit()
                return result[0], {"current": result[1], **result[8]}

            def detail(event_id, public):
                return read_json(versions / public[event_id] / "events" / event_id / "summary.json")["dossier"]

            with (
                crop_publication(root, NOW, (8192, 4096, 2)) as storage,
                patch.multiple("publication_events", read_context=lambda *_, **__: {}, member_keys=lambda *_: {},
                               read_detail_rows=lambda _, ids: dict.fromkeys(ids, details),
                               read_footprints=lambda *_: {"fixture": box(*GRID.bounds).wkb}),
                patch.object(OpticalSource, "candidates", side_effect=[[scene], []]) as catalogue,
                patch.object(OpticalSource, "sample", side_effect=sample),
            ):
                public, prior = run(storage)
                self.assertEqual(set(public), {ids[0], ids[2]})
                self.assertEqual(catalogue.call_count, 2)
                self.assertEqual(storage.eligible, {"2026": 1})
                imagery = detail(ids[0], public)["optical_imagery"]
                self.assertTrue((versions / public[ids[0]] / "events" / ids[0] / imagery).is_file())
                self.assertNotIn("optical_imagery", detail(ids[2], public))
                db.reset_mock()
                public, _ = run(prior=prior)
                self.assertNotIn("optical_imagery", detail(ids[0], public))
                reads = [call.args[1][0] for call in db.execute.call_args_list if call.args[0] == CANDIDATE_ROWS]
                self.assertEqual(reads, [[ids[0]]])
                self.assertEqual(catalogue.call_count, 2)
