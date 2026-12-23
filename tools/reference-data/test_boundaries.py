"""Offline tests for the boundary picture tiles, on made-up places."""
import csv
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from osgeo import gdal
from PIL import Image
from pmtiles.reader import MemorySource, Reader
from shapely import to_wkb
from shapely.geometry import box, mapping

import boundaries
from boundaries_publish import archive_name, labels_name, publish
import canopy
from test_terrain import raster, tile_at

VERSION = "synthetic-v1"
LAST = 7


def pixel(reader, lon, lat, zoom):
    """Read the tile pixel at a place."""
    x, y = tile_at(lon, lat, zoom)
    left, bottom, right, top = boundaries.tile_box(zoom, x, y)
    image = np.asarray(Image.open(BytesIO(reader.get(zoom, x, y))).convert("RGB"))
    px, py = boundaries.project(np.array([[lon, lat]]))[0]
    return image[int((top - py) / (top - bottom) * image.shape[0]), int((px - left) / (right - left) * image.shape[1])].tolist()


class BoundaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        gdal.UseExceptions()
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        units = [
            ("state", 97, "Demo West", 97, box(76, 20, 78, 22)), ("state", 98, "Demo East", 98, box(78, 20, 80, 22)),
            # The east state has ground without a district record.
            ("district", 971, "Demo District", 97, box(76, 20, 78, 22)), ("district", 981, "Demo Hills", 98, box(78, 20, 79, 22)),
        ]
        with (cls.root / "units.csv").open("w", newline="") as file:
            rows = csv.writer(file)
            rows.writerow(["level", "lgd_code", "name", "state", "source", "geometry"])
            rows.writerows([level, code, name, state, "synthetic", to_wkb(shape, hex=True)]
                           for level, code, name, state, shape in units)
        land = {"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {}, "geometry": mapping(box(75, 19, 85, 25))}]}
        (cls.root / "land.geojson").write_text(json.dumps(land))
        with patch.object(boundaries, "BASE_ZOOMS", range(2, LAST + 1)), patch.object(boundaries, "PLACE_ZOOMS", range(2, 7)):
            boundaries.build(cls.root / "units.csv", cls.root / "land.geojson", cls.root, VERSION, 1)
        cls.release = cls.root / VERSION
        trees = cls.root / "trees.tif"
        source = raster(np.full((60, 100), 60, dtype=np.float32), (75, 19, 85, 25))
        gdal.GetDriverByName("GTiff").CreateCopy(str(trees), source)
        with patch.object(canopy, "ZOOMS", range(3, LAST + 1)):
            canopy.build(trees, cls.release, VERSION)
        cls.tiles = {layer: Reader(MemorySource((cls.release / archive_name(layer, VERSION)).read_bytes()))
                     for layer in ("base", "places", "canopy")}

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def test_base_separates_india_other_land_and_lines(self):
        base = self.tiles["base"]
        self.assertEqual(pixel(base, 77, 21, LAST), [240, 0, 0])
        self.assertEqual(pixel(base, 83, 21, 5), [15, 0, 0])
        self.assertEqual(pixel(base, 77, 18.5, 5), [0, 0, 0])
        self.assertGreater(pixel(base, 78, 21, LAST)[1], 200)
        self.assertGreater(pixel(base, 79, 21, LAST)[2], 200)
        self.assertEqual(pixel(base, 79, 21, LAST)[1], 0)

    def test_places_name_the_state_and_district_at_a_pixel(self):
        places = self.tiles["places"]
        self.assertEqual(pixel(places, 77, 21, 6), [97, 971 >> 8, 971 & 255])
        self.assertEqual(pixel(places, 79.5, 21, 6), [98, 0, 0])
        labels = json.loads((self.release / labels_name(VERSION)).read_text())
        self.assertEqual([row[:2] for row in labels["states"]], [[97, "Demo West"], [98, "Demo East"]])
        self.assertAlmostEqual(labels["states"][0][2], 77, 0)
        self.assertEqual(labels["districts"][1][4], 98)
        self.assertEqual(labels["credit"], "Boundaries: Survey of India")

    def test_tree_cover_stops_at_the_boundary(self):
        trees = self.tiles["canopy"]
        self.assertAlmostEqual(pixel(trees, 77, 21, LAST)[0], .6 * 255, delta=4)
        self.assertLess(pixel(trees, 77, 22.2, LAST)[0], 6)
        self.assertIn("ESA WorldCover", trees.metadata()["attribution"])

    def test_publication_is_immutable_and_switches_one_pointer(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pointer = publish(self.release, root)
            self.assertEqual(json.loads((root / "basemap/india/latest.json").read_text()), pointer)
            for layer in ("base", "places", "canopy", "labels"):
                self.assertTrue((root / pointer[layer]).is_file())
            self.assertEqual(publish(self.release, root), pointer)
            (root / pointer["base"]).write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "immutable"):
                publish(self.release, root)


if __name__ == "__main__":
    unittest.main()
