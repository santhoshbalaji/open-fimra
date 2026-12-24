"""Draw recorded forest areas on the tree-cover grid, for private use.

The worker reads this grid to tell whether a satellite pixel lies on recorded forest.
The Forest Survey of India has not given permission to put its layers on the internet.
Keep the input and this file off public hosts. Publish no boundary or name from them.

Mines and works can stand on land that is recorded as forest. Their heat is not a
forest fire, so places that are hot all year are left out of the grid.
"""
import argparse
from itertools import product
import json
import math
from multiprocessing import Pool
from pathlib import Path

from osgeo import gdal, ogr
from pyproj import Transformer

TILE = 5120
# The steady-heat list of the publisher uses this equal-area grid.
CELL_METRES = 500
TO_WGS84 = Transformer.from_crs(6933, 4326, always_xy=True)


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


def steady_windows(cells, transform, width, height):
    """Give the rows and columns that touch each steady place. Its sides follow meridians and parallels."""
    west, dx, _, north, _, dy = transform
    for x, y in cells:
        left, bottom = TO_WGS84.transform(x * CELL_METRES, y * CELL_METRES)
        right, top = TO_WGS84.transform((x + 1) * CELL_METRES, (y + 1) * CELL_METRES)
        columns = max(0, math.floor((left - west) / dx)), min(width, math.ceil((right - west) / dx))
        rows = max(0, math.floor((top - north) / dy)), min(height, math.ceil((bottom - north) / dy))
        if columns[0] < columns[1] and rows[0] < rows[1]:
            yield rows, columns


def build(units, like, output, steady=(), workers=2):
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
    hot = list(steady_windows(steady, transform, width, height))
    marked = 0
    with Pool(workers) as pool:
        for x, y, values in pool.imap(draw, jobs):
            for (top, bottom), (left, right) in hot:
                if top < y + values.shape[0] and bottom > y and left < x + values.shape[1] and right > x:
                    values[max(0, top - y):bottom - y, max(0, left - x):right - x] = 0
            marked += int((values == 100).sum())
            band.WriteArray(values, x, y)
    band = None
    raster.Close()
    temporary.rename(output)
    return {"cells": width * height, "recorded_forest": marked, "steady_places": len(hot)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--units", type=Path, required=True, help="The file that forest_units.py made")
    parser.add_argument("--like", type=Path, required=True, help="The tree-cover grid of the reference build")
    parser.add_argument("--steady", type=Path, required=True, help="The publisher's steady-heat.json")
    parser.add_argument("--output", type=Path, required=True, help="A new .tif file")
    args = parser.parse_args()
    print(build(args.units, args.like, args.output, json.loads(args.steady.read_text())["cells"]))


if __name__ == "__main__":
    main()
