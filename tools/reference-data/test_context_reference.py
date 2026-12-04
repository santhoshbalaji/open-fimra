"""Synthetic GLO-90 and WorldCover source fixtures for the context reference."""

import math
from pathlib import Path
import tempfile
import unittest

import numpy as np
from osgeo import gdal, osr
from shapely.geometry import box

from context_raster import CLASSES, FLAT, METRIC_CRS, TERRAIN_NODATA, spatial_reference, terrain_context
from context_reference import aggregate_classes, derivatives, write_terrain


class ContextReferenceTests(unittest.TestCase):
    def setUp(self):
        gdal.UseExceptions()

    def test_horn_plane_void_and_flat(self):
        y, x = np.mgrid[0:7, 0:7]
        z = 20 + 30 * x - 40 * y
        slope, aspect = derivatives(z.astype(float), 100, 100)
        self.assertTrue((slope == round(math.degrees(math.atan(.5)) * 100)).all())
        self.assertTrue((aspect == 2169).all())
        z = z.astype(float)
        z[3, 3] = np.nan
        slope, aspect = derivatives(z, 100, 100)
        self.assertEqual(int((slope == TERRAIN_NODATA).sum()), 9)
        np.testing.assert_array_equal(slope == TERRAIN_NODATA, aspect == TERRAIN_NODATA)
        slope, aspect = derivatives(np.full((3, 3), 500.), 100, 100)
        self.assertEqual((slope.item(), aspect.item()), (0, FLAT))

    def test_mosaic_before_deriving_at_a_source_tile_seam(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            paths = []
            for i in range(2):
                path = root / f"tile-{i}.tif"
                paths.append(str(path))
                with gdal.GetDriverByName("GTiff").Create(str(path), 12, 24, 1, gdal.GDT_Float32) as raster:
                    raster.SetSpatialRef(spatial_reference(4326))
                    raster.SetGeoTransform((80 + i * .012, .001, 0, 30.012, 0, -.001))
                    heights = np.broadcast_to(500 + (np.arange(12) + 12 * i) * 24.12, (24, 12))
                    raster.GetRasterBand(1).WriteArray(heights)
            output = root / "terrain.tif"
            with gdal.BuildVRT(str(root / "dem.vrt"), paths) as dem:
                write_terrain(dem, output, (80.001, 29.99, 80.023, 30.01))
            projection = osr.CoordinateTransformation(spatial_reference(4326), spatial_reference(METRIC_CRS))
            x, y, _ = projection.TransformPoint(80.012, 30)
            with gdal.Open(str(output)) as raster:
                summary = terrain_context(raster, box(x - 100, y - 100, x + 100, y + 100))
            self.assertAlmostEqual(summary["slope_coverage"], 1)
            self.assertAlmostEqual(summary["slope_mean_deg"], math.degrees(math.atan(.25)), places=2)
            self.assertAlmostEqual(summary["aspect_deg"], 270)

    def test_counts_every_class_and_keeps_unmapped_pixels(self):
        cells = np.repeat(np.arange(12).reshape(3, 4), 10, axis=0).repeat(10, axis=1)
        classes = np.array((*CLASSES, 0), dtype=np.uint8)[cells]
        counts = aggregate_classes(classes)
        for i, band in enumerate(counts):
            self.assertEqual(band.flat[i], 100)
            self.assertEqual(band.sum(), 100)
        np.testing.assert_array_equal(counts.sum(axis=0), [[100] * 4, [100] * 4, [100, 100, 100, 0]])


if __name__ == "__main__":
    unittest.main()
