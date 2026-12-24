"""Area-weighted sampling of the WGS 84 WorldCover tree-cover fraction grid."""

import math

import numpy as np
import shapely
from osgeo import gdal, osr

TREE = "analysis/tree-cover.tif"
NODATA = 255
SHARE_METHOD = "worldcover-overlap-v1"


def open_grid(path):
    gdal.UseExceptions()
    gdal.SetCacheMax(64 * 1024**2)
    raster = gdal.Open(str(path))
    wgs84 = osr.SpatialReference()
    wgs84.ImportFromEPSG(4326)
    wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    _, dx, x_rotation, _, y_rotation, dy = raster.GetGeoTransform()
    if (raster.RasterCount != 1 or raster.GetRasterBand(1).GetNoDataValue() != NODATA
            or not raster.GetSpatialRef() or not raster.GetSpatialRef().IsSame(wgs84)
            or not (dx > 0 and dy < 0 and x_rotation == y_rotation == 0)):
        raster.Close()
        raise ValueError(f"Expected a north-up WGS 84 raster with NoData {NODATA}")
    return raster


def tree_cover_share(raster, footprint, *, native_classes=False, rectangle=False):
    """Return 0–100 or None if the footprint has incomplete raster coverage.

    Only pass rectangle=True for a known, unrotated rectangular footprint.
    Native classes are used for the reference build's accuracy check.
    """
    if footprint.geom_type not in ("Polygon", "MultiPolygon") or footprint.is_empty or not footprint.is_valid:
        raise ValueError("Expected a valid WGS 84 footprint polygon")
    origin_x, dx, _, origin_y, _, dy = raster.GetGeoTransform()
    west, south, east, north = footprint.bounds
    if (west < origin_x or east > origin_x + raster.RasterXSize * dx
            or north > origin_y or south < origin_y + raster.RasterYSize * dy):
        return None
    col = max(0, math.floor((west - origin_x) / dx))
    row = max(0, math.floor((north - origin_y) / dy))
    end_col = min(raster.RasterXSize, math.ceil((east - origin_x) / dx))
    end_row = min(raster.RasterYSize, math.ceil((south - origin_y) / dy))
    values = raster.ReadAsArray(col, row, end_col - col, end_row - row)
    x = origin_x + np.arange(col, end_col) * dx
    y = origin_y + np.arange(row, end_row) * dy
    if rectangle:
        widths = np.maximum(0, np.minimum(east, x + dx) - np.maximum(west, x))
        heights = np.maximum(0, np.minimum(north, y) - np.maximum(south, y + dy))
        areas = heights[:, None] * widths
    else:
        x_cells, y_cells = np.meshgrid(x, y)
        pieces = shapely.intersection(shapely.box(x_cells, y_cells + dy, x_cells + dx, y_cells), footprint)
        areas = shapely.area(pieces)
    covered = areas > abs(dx * dy) * 1e-9
    invalid = 0 if native_classes else NODATA
    if not covered.any() or np.any(values[covered] == invalid):
        return None
    weights = areas * np.cos(np.radians(y[:, None] + dy / 2))
    fractions = (values[covered] == 10) * 100 if native_classes else values[covered]
    # Remove floating-point noise at exact percentage boundaries.
    return round(float(np.average(fractions, weights=weights[covered])), 10)
