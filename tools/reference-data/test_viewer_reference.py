"""Synthetic checks for the private park reference and tree-cover denominators."""

import tempfile
import unittest
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin
from shapely import box

from park_reference import outline
from tree_cover_area import collect


def points(coords):
    return [{"lon": x, "lat": y} for x, y in coords]


class ViewerReferenceTests(unittest.TestCase):
    def test_relation_keeps_closed_holes_and_rejects_open_rings(self):
        outer = [(1, 1), (5, 1), (5, 5), (1, 5), (1, 1)]
        inner = [(2, 2), (3, 2), (3, 3), (2, 3), (2, 2)]
        relation = {"type": "relation", "tags": {"type": "multipolygon"}, "members": [
            {"type": "way", "role": "outer", "geometry": points(outer[:3])},
            {"type": "way", "role": "outer", "geometry": points(outer[2:])},
            {"type": "way", "role": "inner", "geometry": points(inner)},
        ]}
        self.assertEqual(outline(relation).area, 15)
        relation["members"][1]["geometry"].pop()
        with self.assertRaisesRegex(ValueError, "ring"):
            outline(relation)
        relation["tags"]["source:geometry"] = "WDPA"
        with self.assertRaisesRegex(ValueError, "restricted"):
            outline(relation)

    def test_grid_sums_basis_points_and_assigns_cells_once(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "synthetic.tif"
            with rasterio.open(path, "w", driver="GTiff", width=3, height=2, count=1, dtype="uint16",
                               transform=from_origin(0, 200, 100, 100), crs="EPSG:6933") as raster:
                raster.write(np.array([[10_000, 5000, 50], [200, 300, 0]], dtype=np.uint16), 1)
            with rasterio.open(path) as raster:
                shapes = [("0", {}, box(0, 0, 200, 200)), ("1", {}, box(100, 0, 300, 100))]
                self.assertEqual(collect(raster, shapes), [(3, 15_200), (2, 300)])


if __name__ == "__main__":
    unittest.main()
