"""Sample the pinned footprint-context rasters in the equal-area grid."""

from contextlib import ExitStack
import json
import math
from pathlib import Path
import re

import numpy as np
from osgeo import gdal, osr
import shapely

CONTEXT_SCHEMA = 1
TERRAIN = "terrain.tif"
LAND_COVER = "worldcover.tif"
TERRAIN_NODATA = -32768
FLAT = -1
FLAT_SLOPE = 0.5  # Degrees. Below this, the DSM does not provide a reliable direction.
CLASSES = (10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 100)
FRACTION_SCALE = 10_000
METRIC_CRS = 6933


def spatial_reference(epsg):
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(epsg)
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return crs


def east_ground_scale(latitude):
    """Ground metres per EPSG:6933 x metre, at a WGS 84 latitude in degrees."""
    phi = np.deg2rad(latitude)
    eccentricity2 = 0.00669437999014
    standard_parallel = math.cos(math.pi / 6) / math.sqrt(1 - eccentricity2 / 4)
    return np.cos(phi) / np.sqrt(1 - eccentricity2 * np.sin(phi)**2) / standard_parallel


def overlap(raster, footprint, rectangle):
    """Yield band data and overlapping square metres for each intersecting part."""
    left, dx, _, top, _, dy = raster.GetGeoTransform()
    right, bottom = left + raster.RasterXSize * dx, top + raster.RasterYSize * dy
    for part in shapely.get_parts(footprint):
        west, south, east, north = part.bounds
        if west >= right or east <= left or north <= bottom or south >= top:
            continue
        col = max(0, math.floor((west - left) / dx))
        row = max(0, math.floor((north - top) / dy))
        end_col = min(raster.RasterXSize, math.ceil((east - left) / dx))
        end_row = min(raster.RasterYSize, math.ceil((south - top) / dy))
        if end_col <= col or end_row <= row:
            continue
        x, y = left + np.arange(col, end_col) * dx, top + np.arange(row, end_row) * dy
        if rectangle:
            widths = np.maximum(0, np.minimum(east, x + dx) - np.maximum(west, x))
            heights = np.maximum(0, np.minimum(north, y) - np.maximum(south, y + dy))
            areas = heights[:, None] * widths
        else:
            x, y = np.meshgrid(x, y)
            areas = shapely.area(shapely.intersection(shapely.box(x, y + dy, x + dx, y), part))
        has_area = areas > 0
        if has_area.any():
            data = raster.ReadAsArray(col, row, end_col - col, end_row - row)
            yield data[:, has_area], areas[has_area]


def circular_mean(angles, weights):
    radians = np.deg2rad(angles)
    x, y = np.dot(weights, np.cos(radians)), np.dot(weights, np.sin(radians))
    if math.hypot(x, y) <= 1e-6 * weights.sum():
        return None
    bearing = math.degrees(math.atan2(y, x)) % 360
    return 0.0 if math.isclose(bearing, 360, abs_tol=1e-9) else bearing


def coverage(covered, total):
    return min(1.0, float(covered / total))


def terrain_context(raster, footprint, *, rectangle=False):
    windows = list(overlap(raster, footprint, rectangle))
    if windows:
        elevation, slope, aspect = np.concatenate([window[0] for window in windows], axis=1)
        weights = np.concatenate([window[1] for window in windows])
    else:
        elevation = slope = aspect = weights = np.array([])
    valid_elevation = elevation != TERRAIN_NODATA
    valid_slope = slope != TERRAIN_NODATA
    directed = aspect >= 0
    area = footprint.area
    result = {
        "elevation_min_m": None, "elevation_mean_m": None, "elevation_max_m": None,
        "slope_mean_deg": None, "slope_max_deg": None, "aspect_deg": None, "flat": None,
        "elevation_coverage": coverage(weights[valid_elevation].sum(), area),
        "slope_coverage": coverage(weights[valid_slope].sum(), area),
    }
    if valid_elevation.any():
        values = elevation[valid_elevation]
        minimum, maximum = int(values.min()), int(values.max())
        mean = float(np.average(values, weights=weights[valid_elevation]))
        result.update(elevation_min_m=minimum, elevation_max_m=maximum,
                      elevation_mean_m=min(maximum, max(minimum, mean)))
    if valid_slope.any():
        values = slope[valid_slope] / 100
        maximum = float(values.max())
        result.update(slope_mean_deg=min(maximum, float(np.average(values, weights=weights[valid_slope]))),
                      slope_max_deg=maximum, flat=not bool(directed.any()))
    if directed.any():
        result["aspect_deg"] = circular_mean(aspect[directed] / 10, weights[directed])
    return result


def land_cover_context(raster, footprint, *, rectangle=False):
    classified = np.zeros(len(CLASSES), dtype=np.float64)
    for fractions, weights in overlap(raster, footprint, rectangle):
        classified += fractions @ weights
    classified /= FRACTION_SCALE * footprint.area
    # The warp rounds each band independently. Keep any excess within the total.
    total = classified.sum()
    classified /= max(1.0, total)
    return dict(zip(map(str, CLASSES), classified.tolist())) | {"unmapped": max(0.0, float(1 - total))}


def context_path(reference_root, version):
    if not version or version == "current" or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", version):
        raise ValueError("Set FIMRA_CONTEXT_REFERENCE_VERSION to an immutable reference version")
    path = Path(reference_root).expanduser().resolve() / "context" / version
    if path.is_symlink():
        raise ValueError(f"Footprint context reference must be a version directory: {path}")
    manifest = json.loads((path / "manifest.json").read_text())
    if (manifest.get("version"), manifest.get("schema_version")) != (version, CONTEXT_SCHEMA):
        raise ValueError(f"Unexpected footprint context reference version or schema: {path}")
    return path


class ContextRasters(ExitStack):
    def __init__(self, root, version):
        super().__init__()
        path = context_path(root, version)
        gdal.UseExceptions()
        gdal.SetCacheMax(64 * 1024**2)
        metric = spatial_reference(METRIC_CRS)
        self.projection = osr.CoordinateTransformation(spatial_reference(4326), metric)
        with ExitStack() as cleanup:
            self.terrain = cleanup.enter_context(gdal.Open(str(path / TERRAIN)))
            self.land_cover = cleanup.enter_context(gdal.Open(str(path / LAND_COVER)))
            for raster, name, bands, step, nodata, kind in (
                (self.terrain, TERRAIN, 3, 90, TERRAIN_NODATA, gdal.GDT_Int16),
                (self.land_cover, LAND_COVER, len(CLASSES), 100, None, gdal.GDT_UInt16),
            ):
                _, dx, rx, _, ry, dy = raster.GetGeoTransform()
                spatial_ref = raster.GetSpatialRef()
                if (spatial_ref is None or not spatial_ref.IsSame(metric)
                        or (dx, rx, ry, dy, raster.RasterCount) != (step, 0, 0, -step, bands)
                        or any(band.GetNoDataValue() != nodata or band.DataType != kind
                               for band in (raster.GetRasterBand(i) for i in range(1, bands + 1)))):
                    raise ValueError(f"Unexpected footprint context raster grid: {path / name}")
            self.enter_context(cleanup.pop_all())

    def project(self, wkb):
        return shapely.transform(shapely.from_wkb(wkb), self._coordinates)

    def _coordinates(self, xy):
        return np.asarray(self.projection.TransformPoints(xy))[:, :2]

    def sample(self, footprint, *, rectangle=False):
        result = terrain_context(self.terrain, footprint, rectangle=rectangle)
        result["land_cover_shares"] = land_cover_context(self.land_cover, footprint, rectangle=rectangle)
        return result
