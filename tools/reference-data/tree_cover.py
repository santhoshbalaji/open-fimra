"""WorldCover compilation and footprint sampling in WGS 84."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import math
import time
from urllib.parse import urlencode
from xml.etree import ElementTree

import numpy as np
import shapely
from osgeo import gdal, osr

from sources import download

BUCKET = "https://esa-worldcover.s3.eu-central-1.amazonaws.com"
PREFIX = "v200/2021/map/ESA_WorldCover_10m_2021_v200_"
TREE = "analysis/tree-cover.tif"
ACCURACY = "analysis/tree-cover-accuracy.json"
NODATA = 255
GRID = 1 / 1200  # Ten native WorldCover pixels in each dimension.
ATTRIBUTION = (
    "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021)"
    " processed by ESA WorldCover consortium"
)


def grid_extent(bounds, cells_per_degree):
    west, south, east, north = bounds
    return (
        math.floor(west * cells_per_degree), math.floor(south * cells_per_degree),
        math.ceil(east * cells_per_degree), math.ceil(north * cells_per_degree),
    )


def aggregate(classes):
    """Each cell represents 100 source pixels. Missing input masks the cell."""
    height, width = classes.shape
    blocks = classes.reshape(height // 10, 10, width // 10, 10)
    # Reduce contiguous rows first to keep the subsequent ten-column reduction small.
    counts = (blocks == 10).sum(axis=1, dtype=np.uint8).sum(axis=2, dtype=np.uint8)
    complete = (blocks != 0).all(axis=1).all(axis=2)
    counts[~complete] = NODATA
    return counts


def tree_cover_share(raster, footprint, *, native_classes=False):
    """Return 0–100 for a WGS 84 Polygon/MultiPolygon, or None for incomplete coverage.

    Open the GDAL dataset once and reuse it for all footprints in a batch.
    native_classes is for comparison against the original WorldCover grid.
    """
    if footprint.geom_type not in ("Polygon", "MultiPolygon") or footprint.is_empty or not footprint.is_valid:
        raise ValueError("Expected a valid WGS 84 footprint polygon")
    origin_x, dx, _, origin_y, _, dy = raster.GetGeoTransform()
    west, south, east, north = footprint.bounds
    col = max(0, math.floor((west - origin_x) / dx))
    row = max(0, math.floor((north - origin_y) / dy))
    end_col = math.ceil((east - origin_x) / dx)
    end_row = math.ceil((south - origin_y) / dy)
    if west < origin_x or east > origin_x + raster.RasterXSize * dx:
        return None
    if north > origin_y or south < origin_y + raster.RasterYSize * dy:
        return None
    end_col = min(end_col, raster.RasterXSize)
    end_row = min(end_row, raster.RasterYSize)
    values = raster.ReadAsArray(col, row, end_col - col, end_row - row)
    x, y = np.meshgrid(origin_x + np.arange(col, end_col) * dx, origin_y + np.arange(row, end_row) * dy)
    pieces = shapely.intersection(shapely.box(x, y + dy, x + dx, y), footprint)
    areas = shapely.area(pieces)
    covered = areas > abs(dx * dy) * 1e-9
    weights = areas * np.cos(np.radians(y + dy / 2))
    invalid = 0 if native_classes else NODATA
    if not covered.any() or np.any(values[covered] == invalid):
        return None
    fractions = (values[covered] == 10) * 100 if native_classes else values[covered]
    return float(np.average(fractions, weights=weights[covered]))


def tile_inventory(extent, scratch):
    west, south, east, north = extent
    assets, tiles, absent = [], [], []
    inventory = scratch / "worldcover-list.xml"
    for lat in range(math.floor(south / 3600) * 3, math.ceil(north / 3600) * 3, 3):
        lat_name = f'{"N" if lat >= 0 else "S"}{abs(lat):02d}'
        url = f"{BUCKET}/?{urlencode({'list-type': 2, 'prefix': PREFIX + lat_name})}"
        assets.append(download(url, inventory, 1024 * 1024))
        listing = ElementTree.parse(inventory).getroot()
        if listing.findtext("{*}IsTruncated") != "false":
            raise ValueError("Incomplete WorldCover inventory")
        keys = {node.text for node in listing.findall("{*}Contents/{*}Key")}
        for lon in range(math.floor(west / 3600) * 3, math.ceil(east / 3600) * 3, 3):
            lon_name = f'{"E" if lon >= 0 else "W"}{abs(lon):03d}'
            key = PREFIX + lat_name + lon_name + "_Map.tif"
            if key in keys:
                tiles.append((lon, lat, key))
            else:
                absent.append([lon, lat])
    inventory.unlink()
    return assets, tiles, absent


def downloaded_tiles(tiles, scratch):
    """Prefetch up to two compressed tiles while aggregating the current tile."""
    remaining = iter(tiles)
    pending = deque()
    with ThreadPoolExecutor(max_workers=2) as pool:
        def enqueue():
            entry = next(remaining, None)
            if entry is not None:
                filename = entry[2].rsplit("/", 1)[-1]
                path = scratch / filename
                task = pool.submit(download, f"{BUCKET}/{entry[2]}", path, 512 * 1024**2)
                pending.append((entry, path, task))

        enqueue()
        enqueue()
        while pending:
            (lon, lat, key), path, task = pending.popleft()
            source = task.result()
            enqueue()
            yield lon, lat, key, path, source
            path.unlink()


def footprint_at(x, y, size_m, angle):
    half = size_m / 2 / 111_195
    polygon = shapely.affinity.rotate(shapely.box(-half, -half, half, half), angle)
    polygon = shapely.affinity.scale(polygon, xfact=1 / math.cos(math.radians(y)), origin=(0, 0))
    return shapely.affinity.translate(polygon, x, y)


def compare(native, coarse, samples, rng, col, row, width, height):
    if min(width, height) <= 20:
        return
    transform = coarse.GetGeoTransform()
    values = coarse.ReadAsArray(col + 10, row + 10, width - 20, height - 20)
    candidates = {"all_covered": values != NODATA, "mixed_center_cell": (values >= 5) & (values <= 95)}
    for stratum, mask in candidates.items():
        available = np.flatnonzero(mask)
        centers = rng.choice(available, size=min(3, available.size), replace=False)
        for center in centers:
            y, x = np.unravel_index(center, values.shape)
            lon, lat = gdal.ApplyGeoTransform(transform, col + x + 10.5, row + y + 10.5)
            angle = float(rng.integers(0, 90))
            for size in (375, 1000):
                footprint = footprint_at(lon, lat, size, angle)
                fine = tree_cover_share(native, footprint, native_classes=True)
                compiled = tree_cover_share(coarse, footprint)
                if fine is not None and compiled is not None:
                    samples.append({
                        "stratum": stratum, "size_m": size, "center": [lon, lat],
                        "angle_degrees": angle, "native_percent": fine, "compiled_percent": compiled,
                    })


def summarize(samples):
    results = {}
    for stratum in ("all_covered", "mixed_center_cell"):
        results[stratum] = {}
        for size in (375, 1000):
            errors = np.array([abs(s["native_percent"] - s["compiled_percent"]) for s in samples
                               if s["stratum"] == stratum and s["size_m"] == size])
            results[stratum][str(size)] = {
                "count": int(errors.size),
                "mean_absolute_pp": float(errors.mean()) if errors.size else None,
                "p95_absolute_pp": float(np.quantile(errors, 0.95)) if errors.size else None,
                "max_absolute_pp": float(errors.max()) if errors.size else None,
            }
    return results


def build_tree(bounds, output, scratch):
    start = time.monotonic()
    west, south, east, north = extent = grid_extent(bounds, 1200)
    coarse = gdal.GetDriverByName("GTiff").Create(
        str(scratch / "fractions.tif"), east - west, north - south, 1, gdal.GDT_Byte,
        options=["TILED=YES", "COMPRESS=DEFLATE", "SPARSE_OK=YES"],
    )
    coarse.SetGeoTransform((west * GRID, GRID, 0, north * GRID, 0, -GRID))
    wgs84 = osr.SpatialReference()
    wgs84.ImportFromEPSG(4326)
    wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    coarse.SetSpatialRef(wgs84)
    band = coarse.GetRasterBand(1)
    band.SetNoDataValue(NODATA)
    band.SetDescription("Tree cover (ESA WorldCover 2021)")
    band.SetUnitType("percent")
    coarse.SetMetadataItem("ATTRIBUTION", ATTRIBUTION)
    inputs, tiles, absent = tile_inventory(extent, scratch)
    if not tiles:
        raise ValueError("WorldCover has no tiles in the requested bounds")
    samples = []
    rng = np.random.default_rng(2021)
    for lon, lat, key, download_path, source in downloaded_tiles(tiles, scratch):
        tile_west, tile_south = lon * 1200, lat * 1200
        tile_north = tile_south + 3600
        x0, x1 = max(west, tile_west), min(east, tile_west + 3600)
        y0, y1 = max(south, tile_south), min(north, tile_north)
        col, row = x0 - west, north - y1
        width, height = x1 - x0, y1 - y0
        print(f"WorldCover: {key.rsplit('/', 1)[-1]}", flush=True)
        inputs.append(source)
        with gdal.Open(str(download_path)) as native:
            expected = (lon, GRID / 10, 0, lat + 3, 0, -GRID / 10)
            if ((native.RasterXSize, native.RasterYSize) != (36000, 36000)
                    or not np.allclose(native.GetGeoTransform(), expected, rtol=0, atol=1e-10)
                    or native.GetRasterBand(1).GetNoDataValue() != 0
                    or not native.GetSpatialRef().IsSame(wgs84)):
                raise ValueError(f"Unexpected WorldCover grid: {key}")
            for offset in range(0, height, 64):
                rows = min(64, height - offset)
                data = native.ReadAsArray((x0 - tile_west) * 10, (tile_north - y1 + offset) * 10,
                                          width * 10, rows * 10)
                band.WriteArray(aggregate(data), col, row + offset)
            compare(native, coarse, samples, rng, col, row, width, height)
    band = None
    coarse.Close()
    with gdal.Translate(str(output / TREE), str(scratch / "fractions.tif"), format="COG",
                        creationOptions=["COMPRESS=DEFLATE", "RESAMPLING=AVERAGE", "NUM_THREADS=1"]):
        pass
    (scratch / "fractions.tif").unlink()
    return {
        "title": "ESA WorldCover 2021 v200",
        "source": "https://esa-worldcover.org/en/data-access",
        "license": "CC BY 4.0",
        "license_url": "https://creativecommons.org/licenses/by/4.0/",
        "attribution": ATTRIBUTION,
        "inputs": inputs,
        "unlisted_tiles": absent,
        "steps": ["Clip to the snapped WGS 84 coverage grid",
                  "Count class 10 in native 10 × 10 blocks, masking incomplete blocks",
                  "Write byte COG with average overviews and NoData 255"],
        "elapsed_seconds": round(time.monotonic() - start, 2),
    }, {"seed": 2021, "units": "percentage points", "summary": summarize(samples), "samples": samples}
