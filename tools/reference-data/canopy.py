"""Build tree-cover tiles for India from the reference raster and the boundary tiles."""
import argparse
from io import BytesIO
from pathlib import Path
import tempfile

import numpy as np
from osgeo import gdal
from PIL import Image
from pmtiles.reader import MmapSource, Reader
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write

from boundaries_publish import archive_name
from terrain import TREE_CREDIT, level_band, mercator, project_raster, tile_grid, tile_window

SIZE = 512
ZOOMS = range(3, 11)
QUALITY = 62


def india_cover(reader, z, x, y):
    """Read India's share of each pixel from the base tile that covers this one."""
    data = reader.get(z, x, y)
    if data is None:
        return None
    packed = np.asarray(Image.open(BytesIO(data)).convert("RGB"))[..., 0] >> 4
    step = packed.shape[0] // SIZE
    return packed.reshape(SIZE, step, SIZE, step).mean(axis=(1, 3)) / 15


def build(raster, boundaries, version):
    target = boundaries / archive_name("canopy", version)
    if target.exists():
        raise ValueError(f"Tree-cover tiles already exist: {target}")
    with (tempfile.TemporaryDirectory(prefix="fimra-canopy-") as scratch,
          (boundaries / archive_name("base", version)).open("rb") as base):
        reader = Reader(MmapSource(base))
        header = reader.header()
        west, south, east, north = (header[key] / 1e7 for key in ("min_lon_e7", "min_lat_e7", "max_lon_e7", "max_lat_e7"))
        extent = (*mercator(west, south), *mercator(east, north))
        finest, pixel, _ = tile_grid(extent, max(ZOOMS))
        # The shared grid counts 256 px tiles. These hold twice as many pixels.
        pixel /= SIZE / 256
        canopy = project_raster(str(raster), Path(scratch) / "canopy.tif", finest, pixel, len(ZOOMS) - 1,
                                output_type=gdal.GDT_Byte, nodata=255)
        with write(target) as archive:
            for z in ZOOMS:
                grid, step, tiles = tile_grid(extent, z)
                step /= SIZE / 256
                left, top = round((grid[0] - finest[0]) / step), round((finest[3] - grid[3]) / step)
                band = level_band(canopy, max(ZOOMS) - z)
                x0 = round((grid[0] + 20037508.342789244) / (step * SIZE))
                y0 = round((20037508.342789244 - grid[3]) / (step * SIZE))
                count = 0
                for tileid, tx, ty in tiles:
                    cover = india_cover(reader, z, x0 + tx, y0 + ty)
                    if cover is None or not cover.any():
                        continue
                    share = tile_window(band, left + tx * SIZE, top + ty * SIZE, SIZE, 255).astype(np.float32)
                    share = np.where(share == 255, 0, share) / 100 * cover
                    if share.max() < 0.02:
                        continue
                    grey = Image.fromarray(np.rint(share * 255).astype(np.uint8))
                    with BytesIO() as output:
                        grey.convert("RGB").save(output, format="WEBP", quality=QUALITY, method=4)
                        assert tileid == zxy_to_tileid(z, x0 + tx, y0 + ty)
                        archive.write_tile(tileid, output.getvalue())
                    count += 1
                print(f"Zoom {z}: {count} tiles", flush=True)
            archive.finalize({
                "tile_type": TileType.WEBP, "tile_compression": Compression.NONE,
                **{key: header[key] for key in ("min_lon_e7", "min_lat_e7", "max_lon_e7", "max_lat_e7",
                                                "center_lon_e7", "center_lat_e7")},
                "center_zoom": min(ZOOMS),
            }, {"name": "ESA WorldCover tree cover in India", "attribution": TREE_CREDIT,
                "license": "https://creativecommons.org/licenses/by/4.0/"})
    print(f"{target.name}: {target.stat().st_size:,} bytes")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raster", type=Path, required=True)
    parser.add_argument("--boundaries", type=Path, required=True, help="a folder written by boundaries.py")
    args = parser.parse_args()
    gdal.UseExceptions()
    gdal.SetConfigOption("GDAL_NUM_THREADS", "2")
    gdal.SetCacheMax(128 * 1024 * 1024)
    build(args.raster, args.boundaries, args.boundaries.name)


if __name__ == "__main__":
    main()
