"""Draw recorded forest areas on the tree-cover grid, for private use.

The worker reads this grid to tell whether a satellite pixel lies on recorded forest.
The Forest Survey of India has not given permission to put its layers on the internet.
Keep the input and this file off public hosts. Publish no boundary or name from them.
"""
import argparse
from itertools import product
from multiprocessing import Pool
from pathlib import Path

from osgeo import gdal, ogr

TILE = 5120


def grid(path):
    with gdal.Open(str(path)) as raster:
        return raster.RasterXSize, raster.RasterYSize, raster.GetGeoTransform(), raster.GetProjection()


def draw(job):
    """Mark each cell whose centre is inside a recorded forest area."""
    units, x, y, width, height, transform, projection = job
    west, dx, _, north, _, dy = transform
    west, north = west + x * dx, north + y * dy
    data = ogr.Open(str(units))
    layer = data.GetLayer(0)
    layer.SetAttributeFilter("recorded = 1")
    layer.SetSpatialFilterRect(west, north + height * dy, west + width * dx, north)
    tile = gdal.GetDriverByName("MEM").Create("", width, height, 1, gdal.GDT_Byte)
    tile.SetGeoTransform((west, dx, 0, north, 0, dy))
    tile.SetProjection(projection)
    gdal.RasterizeLayer(tile, [1], layer, burn_values=[100])
    return x, y, tile.ReadAsArray()


def build(units, like, output, workers=2):
    gdal.UseExceptions()
    ogr.UseExceptions()
    if output.exists():
        raise ValueError(f"{output} exists. Use a new name for a new build")
    width, height, transform, projection = grid(like)
    temporary = output.with_name(f".{output.name}")
    raster = gdal.GetDriverByName("GTiff").Create(str(temporary), width, height, 1, gdal.GDT_Byte, [
        "TILED=YES", "BLOCKXSIZE=512", "BLOCKYSIZE=512", "COMPRESS=DEFLATE", "SPARSE_OK=TRUE",
    ])
    raster.SetGeoTransform(transform)
    raster.SetProjection(projection)
    band = raster.GetRasterBand(1)
    band.SetNoDataValue(255)
    jobs = [(units, x, y, min(TILE, width - x), min(TILE, height - y), transform, projection)
            for y, x in product(range(0, height, TILE), range(0, width, TILE))]
    marked = 0
    with Pool(workers) as pool:
        for x, y, values in pool.imap(draw, jobs):
            marked += int((values == 100).sum())
            band.WriteArray(values, x, y)
    band = None
    raster.Close()
    temporary.rename(output)
    return {"cells": width * height, "recorded_forest": marked}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--units", type=Path, required=True, help="The file that forest_units.py made")
    parser.add_argument("--like", type=Path, required=True, help="The tree-cover grid of the reference build")
    parser.add_argument("--output", type=Path, required=True, help="A new .tif file")
    args = parser.parse_args()
    print(build(args.units, args.like, args.output))


if __name__ == "__main__":
    main()
