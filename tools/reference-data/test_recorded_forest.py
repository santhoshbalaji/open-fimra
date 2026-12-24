"""Offline test for the private recorded forest grid, on made-up places."""
from pathlib import Path
import tempfile
import unittest

from osgeo import gdal, ogr, osr

import recorded_forest


class RecordedForestTests(unittest.TestCase):
    def test_marks_cells_across_tiles_and_skips_other_units(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            grid = osr.SpatialReference()
            grid.ImportFromEPSG(4326)
            size = recorded_forest.TILE + 40
            like = gdal.GetDriverByName("GTiff").Create(str(root / "like.tif"), size, 50, 1, gdal.GDT_Byte,
                                                        ["SPARSE_OK=TRUE"])
            like.SetGeoTransform((70, .001, 0, 20, 0, -.001))
            like.SetProjection(grid.ExportToWkt())
            like.Close()
            units = ogr.GetDriverByName("FlatGeobuf").CreateDataSource(str(root / "units.fgb"))
            layer = units.CreateLayer("forest-units", grid, ogr.wkbUnknown, ["SPATIAL_INDEX=YES"])
            layer.CreateField(ogr.FieldDefn("recorded", ogr.OFTInteger))
            # The first forest crosses the edge between two tiles. The second area is only a beat.
            edge = 70 + recorded_forest.TILE * .001
            for west, east, recorded in ((edge - .01, edge + .01, 1), (70.1, 70.2, 0)):
                feature = ogr.Feature(layer.GetLayerDefn())
                feature.SetField("recorded", recorded)
                feature.SetGeometry(ogr.CreateGeometryFromWkt(
                    f"POLYGON (({west} 19.98,{east} 19.98,{east} 19.99,{west} 19.99,{west} 19.98))"))
                layer.CreateFeature(feature)
            layer = units = None
            result = recorded_forest.build(root / "units.fgb", root / "like.tif", root / "forest.tif")
            self.assertEqual(result, {"cells": size * 50, "recorded_forest": 200, "steady_places": 0})
            with gdal.Open(str(root / "forest.tif")) as raster:
                values = raster.ReadAsArray()
                self.assertEqual(raster.GetRasterBand(1).GetNoDataValue(), 255)
            self.assertEqual({(int(y), int(x)) for y, x in zip(*values.nonzero())},
                             {(y, x) for y in range(10, 20)
                              for x in range(recorded_forest.TILE - 10, recorded_forest.TILE + 10)})
            self.assertEqual(values.max(), 100)

            # A place that is hot all year is taken out on both sides of the tile edge.
            x, y = recorded_forest.TO_WGS84.transform(edge, 19.985, direction="INVERSE")
            cell = [int(x // 500), int(y // 500)]
            result = recorded_forest.build(root / "units.fgb", root / "like.tif", root / "quiet.tif", [cell, [0, 0]])
            self.assertEqual(result["steady_places"], 1)
            with gdal.Open(str(root / "quiet.tif")) as raster:
                quiet = raster.ReadAsArray()
            taken = values != quiet
            self.assertEqual(quiet[15, recorded_forest.TILE], 0)
            self.assertEqual(int(taken.sum()), int(values.sum() - quiet.sum()) // 100)
            self.assertTrue(20 <= taken.sum() <= 49, taken.sum())
            self.assertTrue(taken[:, recorded_forest.TILE:].any())
            with self.assertRaisesRegex(ValueError, "exists"):
                recorded_forest.build(root / "units.fgb", root / "like.tif", root / "forest.tif")


if __name__ == "__main__":
    unittest.main()
