"""Small synthetic checks for raster sampling and publication verification."""
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from osgeo import gdal
from shapely.geometry import Polygon, box

from basemap import VECTORS
from reference import coverage, resolve_version
from tree_cover import aggregate, tree_cover_share
from verification import EXPECTED_FILES, verify, verify_vectors

gdal.UseExceptions()


class TreeCoverTest(unittest.TestCase):
    def test_class_counts_and_nodata_are_distinct(self):
        classes = np.full((10, 30), 30, dtype=np.uint8)
        classes[:3, :10] = 10
        classes[0, -1] = 0
        np.testing.assert_array_equal(aggregate(classes), [[30, 0, 255]])

    def test_partial_cells_are_weighted_by_overlap(self):
        # A one-row synthetic raster with different shares on each side.
        raster = gdal.GetDriverByName("MEM").Create("", 2, 1, 1, gdal.GDT_Byte)
        raster.SetGeoTransform((0, 0.001, 0, 0.001, 0, -0.001))
        raster.GetRasterBand(1).WriteArray(np.array([[100, 0]], dtype=np.uint8))
        polygon = Polygon([(0.0005, 0), (0.002, 0), (0.0005, 0.001)])
        self.assertAlmostEqual(tree_cover_share(raster, polygon), 100 * (1 - (2 / 3) ** 2))
        raster.GetRasterBand(1).WriteArray(np.array([[100, 255]], dtype=np.uint8))
        self.assertIsNone(tree_cover_share(raster, polygon))
        self.assertEqual(tree_cover_share(raster, box(0, 0, 0.001, 0.001)), 100)
        self.assertIsNone(tree_cover_share(raster, box(-0.001, 0, 0.001, 0.001)))

    def test_native_class_raster_benchmarks_only_class_ten(self):
        raster = gdal.GetDriverByName("MEM").Create("", 2, 1, 1, gdal.GDT_Byte)
        raster.SetGeoTransform((0, 0.001, 0, 0.001, 0, -0.001))
        raster.GetRasterBand(1).WriteArray(np.array([[10, 95]], dtype=np.uint8))
        self.assertAlmostEqual(tree_cover_share(raster, box(0, 0, 0.002, 0.001), native_classes=True), 50)


class PublicationTest(unittest.TestCase):
    def test_unlisted_public_layer_is_rejected_before_reading_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            for file in EXPECTED_FILES | {"manifest.json", "public/ref_admin.geojson"}:
                child = path / file
                child.parent.mkdir(exist_ok=True)
                child.touch()
            with self.assertRaisesRegex(ValueError, "Unexpected reference build contents"):
                verify(path)

    def test_administrative_properties_are_rejected_even_on_allowlisted_layer(self):
        bounds = coverage("66,5,100,39")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "public").mkdir()
            for name in VECTORS:
                features = []
                if name == "physical-labels":
                    features.append({
                        "type": "Feature", "geometry": {"type": "Point", "coordinates": [80, 15]},
                        "properties": {"lgd_code": 9001},
                    })
                (path / f"public/{name}.geojson").write_text(json.dumps({
                    "type": "FeatureCollection", "features": features,
                }))
            with self.assertRaisesRegex(ValueError, "Unexpected public property"):
                verify_vectors(path, bounds)

    def test_current_pointer_rejects_path_traversal(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "v1").mkdir()
            (path / "current").write_text("v1\n")
            self.assertEqual(resolve_version(path), path / "v1")
            (path / "current").write_text("../elsewhere\n")
            with self.assertRaises(ValueError):
                resolve_version(path)


if __name__ == "__main__":
    unittest.main()
