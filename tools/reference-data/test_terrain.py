"""Offline tests for Fire Map raster archives and their publication."""
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np
from osgeo import gdal
from PIL import Image
from pmtiles.reader import MemorySource, Reader
from pmtiles.tile import TileType

from basemap import spatial_ref
from sources import fingerprint
from terrain import build_archives, mercator, relief, tile_feather, WORLD
from terrain_dem import tile_names
from terrain_publish import archive_name, LAYERS, publish


def tile_at(lon, lat, zoom):
    easting, northing = mercator(lon, lat)
    return int((easting / WORLD + 0.5) * (1 << zoom)), int((0.5 - northing / WORLD) * (1 << zoom))


def raster(values, bounds):
    west, south, east, north = bounds
    rows, columns = values.shape
    dataset = gdal.GetDriverByName("MEM").Create("", columns, rows, 1, gdal.GDT_Float32)
    dataset.SetProjection(spatial_ref(4326).ExportToWkt())
    dataset.SetGeoTransform((west, (east - west) / columns, 0, north, 0, (south - north) / rows))
    dataset.GetRasterBand(1).WriteArray(values)
    return dataset


class TerrainTests(unittest.TestCase):
    def test_catalogue_uses_covering_and_adjacent_tiles(self):
        wanted = "Copernicus_DSM_COG_30_N05_00_E066_00_DEM"
        adjacent = "Copernicus_DSM_COG_30_N04_00_E065_00_DEM"
        outside = "Copernicus_DSM_COG_30_N04_00_W065_00_DEM"
        self.assertEqual(list(tile_names("\n".join([wanted, adjacent, outside, "invalid"]), (66, 5, 100, 39))),
                         [wanted, adjacent])

    def test_feather_and_relief(self):
        self.assertEqual(tile_feather(np.array([60_000]), np.array([60_000]), (0, 0, 120_000, 120_000))[0, 0], 1)
        self.assertEqual(tile_feather(np.array([0]), np.array([60_000]), (0, 0, 120_000, 120_000))[0, 0], 0)
        _, flat = relief(np.full((4, 4), 100, dtype=np.float32), 10)
        np.testing.assert_allclose(flat, 0, atol=1e-6)
        _, slope = relief(np.tile(np.arange(4, dtype=np.float32) * 10, (4, 1)), 10)
        self.assertTrue((slope > 0.02).all())

    def test_build_land_mask_and_publish(self):
        with tempfile.TemporaryDirectory() as directory:
            self.check_publication(Path(directory))

    def check_publication(self, root):
        bounds = (74.0, 15.0, 75.5, 16.5)
        land = root / "land.geojson"
        ring = [[74.0, 15.0], [74.8, 15.0], [74.8, 16.5], [74.0, 16.5], [74.0, 15.0]]
        land.write_text(json.dumps({"type": "FeatureCollection", "features": [{
            "type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [ring]},
        }]}))
        dem = raster(np.tile(np.linspace(0, 6000, 640, dtype=np.float32), (640, 1)), bounds)
        trees = raster(np.full((640, 640), 80, dtype=np.float32), bounds)
        build = root / "build"
        build.mkdir()
        version = "synthetic-v1"
        build_archives(dem, trees, land, build, root, version, bounds, zooms=(8, 9))
        files = {}
        for layer in LAYERS:
            name = archive_name(layer, version)
            archive = build / name
            files[name] = fingerprint(archive)
            reader = Reader(MemorySource(archive.read_bytes()))
            self.assertEqual(reader.header()["tile_type"], TileType.WEBP)
            self.assertEqual((reader.header()["min_zoom"], reader.header()["max_zoom"]), (8, 9))
            tile = Image.open(BytesIO(reader.get(9, *tile_at(74.65, 15.75, 9))))
            transparent, opaque = tile.getchannel("A").getextrema()
            self.assertEqual(transparent, 0)
            self.assertGreater(opaque, 0)
            self.assertIsNone(reader.get(9, *tile_at(75.3, 15.75, 9)))

        manifest = build / "manifest.json"
        manifest.write_text(json.dumps({"version": version, "files": files}))
        root = root / "published"
        paths = publish(build, root)
        pointer_path = root / "basemap/latest.json"
        pointer = pointer_path.read_text()
        self.assertEqual(json.loads(pointer), {"version": version, **paths})
        self.assertEqual(publish(build, root), paths)
        archive = build / archive_name("tree", version)
        archive.write_bytes(archive.read_bytes() + b"modified")
        with self.assertRaisesRegex(ValueError, "differs from build manifest"):
            publish(build, root)
        files[archive.name] = fingerprint(archive)
        manifest.write_text(json.dumps({"version": version, "files": files}))
        with self.assertRaisesRegex(ValueError, "immutable"):
            publish(build, root)
        self.assertEqual(pointer_path.read_text(), pointer)


if __name__ == "__main__":
    gdal.UseExceptions()
    unittest.main()
