"""Tests for the optional forest names, on made-up places."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from osgeo import ogr, osr
from shapely import to_wkb
from shapely.geometry import box

import publication_forest as forest

FIRST, SECOND, CLEAR = "IN-2026-AAAA", "IN-2026-AABA", "IN-2026-AACA"


def forest_file(path):
    grid = osr.SpatialReference()
    grid.ImportFromEPSG(4326)
    data = ogr.GetDriverByName("FlatGeobuf").CreateDataSource(str(path))
    layer = data.CreateLayer("units", grid, ogr.wkbPolygon)
    for name in forest.NAMES:
        layer.CreateField(ogr.FieldDefn(name, ogr.OFTString))
    layer.CreateField(ogr.FieldDefn("recorded", ogr.OFTInteger))
    for shape, names, recorded in [
        (box(78, 22, 79, 23), {"division": "Wide Division"}, 1),
        (box(78, 22, 78.5, 23), {"beat": "Demo", "range": "Lake", "division": "Hills"}, 0),
        (box(80, 22, 81, 23), {"forest": "Demo Forest"}, 1),
    ]:
        feature = ogr.Feature(layer.GetLayerDefn())
        for name, value in names.items():
            feature.SetField(name, value)
        feature.SetField("recorded", recorded)
        feature.SetGeometry(ogr.CreateGeometryFromWkb(to_wkb(shape)))
        layer.CreateFeature(feature)


class ForestNameTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.path = self.work / "units.fgb"
        forest_file(self.path)
        self.places = {FIRST: [78.2, 22.5], SECOND: [80.5, 22.5], CLEAR: [85, 25]}

    def look_up(self):
        refs = {"current": {event: [1, "key", location] for event, location in self.places.items()}}
        with patch.object(forest, "catalogue_refs", return_value=refs), \
                patch.object(forest, "units_at", wraps=forest.units_at) as lookups:
            return forest.forest_units(self.work, self.work, "key", self.path), lookups.call_count

    def test_a_fire_gets_the_names_at_its_position(self):
        self.assertEqual(self.look_up(), ({
            FIRST: {"beat": "Demo", "range": "Lake", "division": "Hills", "recorded": True},
            SECOND: {"forest": "Demo Forest", "recorded": True},
        }, 3))

    def test_only_new_or_moved_fires_are_looked_up_again(self):
        self.look_up()
        self.assertEqual(self.look_up()[1], 0)
        self.places[FIRST] = [78.7, 22.5]
        found, lookups = self.look_up()
        self.assertEqual((found[FIRST], lookups), ({"division": "Wide Division", "recorded": True}, 1))
        os.utime(self.path, (1, 1))
        self.assertEqual(self.look_up()[1], 3, "A new forest file starts again")

    def test_output_holds_names_in_small_files(self):
        output = Mock(files={})
        written = {}

        def put(name, limit, value):
            written[name] = value
            output.files[name] = {"path": f"o/{name}"}

        output.put.side_effect = put
        found, _ = self.look_up()
        forest.write_forest(output, found)
        self.assertEqual(written[forest.INDEX]["fires"], {"A": "o/forest/A.json", "B": "o/forest/B.json"})
        self.assertEqual(written["forest/B.json"]["fires"], {SECOND: found[SECOND]})
        self.assertNotIn("coordinates", str(written))


if __name__ == "__main__":
    unittest.main()
