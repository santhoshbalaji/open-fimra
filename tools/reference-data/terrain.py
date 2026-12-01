"""Build versioned WorldCover and Copernicus relief PMTiles for the Fire Map."""
import argparse
from contextlib import ExitStack
from io import BytesIO
import json
import math
from pathlib import Path
import tempfile
import time

import numpy as np
from osgeo import gdal
from PIL import Image
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write

from reference import DEFAULT_BOUNDS, coverage, version_name
from sources import fingerprint
from terrain_dem import BUCKET, dem_tiles
from terrain_publish import archive_name

WORLD = 2 * math.pi * 6378137
TILE_SIZE = 256
ZOOMS = range(5, 11)
FEATHER = 60_000
ELEVATION_NODATA = -9999
DEM_LICENCE = (
    "https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/"
    "copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf#page=19"
)
DEM_CREDIT = (
    "produced using Copernicus WorldDEM™-90 © DLR e.V. 2010-2014 and © Airbus Defence and "
    "Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved"
)
DEM_NOTICE = (
    "The organisations in charge of the Copernicus programme by law or by delegation do not incur "
    "any liability for any use of the Copernicus WorldDEM™-90"
)
TREE_CREDIT = "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium"
LAND_CREDIT = "Made with Natural Earth"
METADATA = {
    "terrain": {"name": "Copernicus GLO-90 relief", "attribution": f"{DEM_CREDIT}. {LAND_CREDIT}.",
                "license": DEM_LICENCE, "notice": DEM_NOTICE},
    "tree": {"name": "ESA WorldCover tree cover", "attribution": f"{TREE_CREDIT}. {LAND_CREDIT}.",
             "license": "https://creativecommons.org/licenses/by/4.0/"},
}


def mercator(lon, lat):
    return lon * WORLD / 360, math.asinh(math.tan(math.radians(lat))) * WORLD / (2 * math.pi)


def tile_grid(extent, z):
    west, south, east, north = extent
    span = WORLD / (1 << z)
    x0, x1 = math.floor((west + WORLD / 2) / span), math.ceil((east + WORLD / 2) / span)
    y0, y1 = math.floor((WORLD / 2 - north) / span), math.ceil((WORLD / 2 - south) / span)
    left, top = x0 * span - WORLD / 2, WORLD / 2 - y0 * span
    bounds = (left, top - (y1 - y0) * span, left + (x1 - x0) * span, top)
    tiles = sorted((zxy_to_tileid(z, x, y), x - x0, y - y0) for x in range(x0, x1) for y in range(y0, y1))
    return bounds, span / TILE_SIZE, tiles


def project_raster(source, path, grid, step, levels, *, output_type, nodata):
    print(f"Projecting {path.stem} to the finest tile grid", flush=True)
    raster = gdal.Warp(str(path), source, format="GTiff", dstSRS="EPSG:3857",
                       outputBounds=grid, xRes=step, yRes=step, resampleAlg="average",
                       dstNodata=nodata, outputType=output_type, multithread=True, warpMemoryLimit=128,
                       creationOptions=["TILED=YES", "COMPRESS=ZSTD", "SPARSE_OK=YES"])
    raster.BuildOverviews("AVERAGE", [2 ** level for level in range(1, levels + 1)])
    raster.FlushCache()
    return raster


def level_band(raster, level):
    band = raster.GetRasterBand(1)
    return band.GetOverview(level - 1) if level else band


def tile_window(band, x, y, size, fill):
    # Lower-zoom tiles can extend beyond the aligned source grid.
    left, top = max(x, 0), max(y, 0)
    width = min(x + size, band.XSize) - left
    height = min(y + size, band.YSize) - top
    if width == size and height == size:
        return band.ReadAsArray(left, top, width, height)
    pixels = np.full((size, size), fill, dtype=np.float32)
    if width > 0 and height > 0:
        dx, dy = left - x, top - y
        pixels[dy:dy + height, dx:dx + width] = band.ReadAsArray(left, top, width, height)
    return pixels


def tile_feather(x, y, extent):
    west, south, east, north = extent
    dx = np.clip(np.minimum(x - west, east - x) / FEATHER, 0, 1)
    dy = np.clip(np.minimum(y - south, north - y) / FEATHER, 0, 1)
    return (dy * dy * (3 - 2 * dy))[:, None] * dx * dx * (3 - 2 * dx)


def relief(elevation, ground_step):
    # Each tile has a one-pixel halo sampled from the same projected grid.
    # Combine four lights, with a dominant northwest light and softer fill.
    center = elevation[1:-1, 1:-1]
    neighbors = (elevation[1:-1, 2:], elevation[1:-1, :-2], elevation[:-2, 1:-1], elevation[2:, 1:-1])
    east, west, north, south = [np.where(np.isfinite(value), value, center) for value in neighbors]
    dx = (east - west) / (2 * ground_step)
    dy = (north - south) / (2 * ground_step)
    normal = np.sqrt(1 + dx * dx + dy * dy)
    light = np.zeros_like(center)
    altitude = math.radians(42)
    flat = math.sin(altitude)
    for azimuth, weight in ((315, .55), (270, .20), (225, .15), (45, .10)):
        azimuth = math.radians(azimuth)
        across = math.cos(altitude) * (dx * math.sin(azimuth) + dy * math.cos(azimuth))
        light += weight * np.maximum((flat - across) / normal, 0)
    contrast = np.nan_to_num(light - flat)
    brightness = np.where(contrast > 0, 255, 0).astype(np.uint8)
    alpha = np.abs(contrast) ** .85 * np.where(contrast > 0, 1.12, .52)
    return brightness, alpha


def webp(value, alpha):
    # Levels of four are below visible precision after the map's opacity
    # adjustment and avoid spending bytes on near-transparent texture.
    opacity = (np.rint(np.clip(alpha, 0, 1) * 63) * 4).astype(np.uint8)
    if not opacity.any():
        return None
    rgba = np.empty((TILE_SIZE, TILE_SIZE, 4), dtype=np.uint8)
    rgba[:, :, :3] = value
    rgba[:, :, 3] = opacity
    with BytesIO() as output:
        Image.fromarray(rgba).save(output, format="WEBP", lossless=True, method=3)
        return output.getvalue()


def build_archives(dem, trees, land, output, scratch, version, bounds):
    west, south, east, north = bounds
    extent = (*mercator(west, south), *mercator(east, north))
    finest, pixel, _ = tile_grid(extent, max(ZOOMS))
    levels = len(ZOOMS) - 1
    elevation = project_raster(dem, scratch / "elevation.tif", finest, pixel, levels,
                               output_type=gdal.GDT_Float32, nodata=ELEVATION_NODATA)
    canopy = project_raster(trees, scratch / "canopy.tif", finest, pixel, levels,
                            output_type=gdal.GDT_Byte, nodata=255)
    projected = gdal.VectorTranslate("", str(land), format="MEM", dstSRS="EPSG:3857")
    # Rasterize at twice the finest tile resolution and average to give
    # coastlines subpixel coverage. This scratch raster lives on disk.
    mask = gdal.Rasterize(str(scratch / "land.tif"), projected, outputBounds=finest,
                          xRes=pixel / 2, yRes=pixel / 2, burnValues=[255], outputType=gdal.GDT_Byte,
                          creationOptions=["TILED=YES", "COMPRESS=DEFLATE", "SPARSE_OK=YES"])
    mask.BuildOverviews("AVERAGE", [2 ** level for level in range(1, levels + 2)])
    mask.FlushCache()
    with ExitStack() as stack:
        archives = {kind: stack.enter_context(write(output / archive_name(kind, version))) for kind in METADATA}
        for z in ZOOMS:
            previous_counts = {kind: archive.addressed_tiles for kind, archive in archives.items()}
            grid, pixel, tiles = tile_grid(extent, z)
            level = max(ZOOMS) - z
            coast = level_band(mask, level + 1)
            tree_band = level_band(canopy, level)
            height = level_band(elevation, level)
            left = round((grid[0] - finest[0]) / pixel)
            top = round((finest[3] - grid[3]) / pixel)
            indices = np.arange(TILE_SIZE) + 0.5
            for tileid, tx, ty in tiles:
                x, y = tx * TILE_SIZE, ty * TILE_SIZE
                land_pixels = tile_window(coast, left + x, top + y, TILE_SIZE, 0) / 255
                if not land_pixels.any():
                    continue
                eastings = grid[0] + (x + indices) * pixel
                northings = grid[3] - (y + indices) * pixel
                envelope = land_pixels * tile_feather(eastings, northings, extent)
                if not envelope.any():
                    continue
                fraction = tile_window(tree_band, left + x, top + y, TILE_SIZE, 255)
                fraction = np.where(fraction == 255, 0, fraction) / 100
                tree = webp((82, 183, 136), envelope * np.clip(fraction, 0, 1))
                if tree:
                    archives["tree"].write_tile(tileid, tree)
                heights = tile_window(height, left + x - 1, top + y - 1, TILE_SIZE + 2, ELEVATION_NODATA)
                heights = np.where(heights == ELEVATION_NODATA, np.nan, heights)
                # Mercator spacing is larger than ground spacing by sec(latitude).
                ground_step = (pixel / np.cosh(northings * (2 * math.pi / WORLD)))[:, None]
                brightness, alpha = relief(heights, ground_step)
                shade = webp(brightness[:, :, None], envelope * alpha)
                if shade:
                    archives["terrain"].write_tile(tileid, shade)
            for kind, archive in archives.items():
                if archive.addressed_tiles == previous_counts[kind]:
                    raise ValueError(f"No visible {kind} tiles at zoom {z}")
            print(f"Finished zoom {z} ({len(tiles)} candidate tiles)", flush=True)
        for kind, archive in archives.items():
            archive.finalize({
                "tile_type": TileType.WEBP, "tile_compression": Compression.NONE,
                **{f"{key}_e7": round(value * 1e7) for key, value in zip(
                    ("min_lon", "min_lat", "max_lon", "max_lat"), bounds)},
                "center_lon_e7": round((west + east) * 5e6), "center_lat_e7": round((south + north) * 5e6),
                "center_zoom": min(ZOOMS),
            }, METADATA[kind])


def build(reference, root, version, bounds):
    start = time.monotonic()
    root.mkdir(parents=True, exist_ok=True)
    destination = root / version
    if destination.exists():
        raise ValueError(f"Terrain version already exists: {destination}")
    trees = reference / "analysis/tree-cover.tif"
    land = reference / "public/land.geojson"
    for path in (trees, land):
        if not path.is_file():
            raise ValueError(f"Missing reference data: {path}")
    tiles = dem_tiles(root / "dem-copernicus-glo90-2021", bounds)
    with (tempfile.TemporaryDirectory(prefix=".terrain-", dir=root) as stage_root,
          tempfile.TemporaryDirectory(prefix="fimra-terrain-") as temporary):
        scratch = Path(temporary)
        stage = Path(stage_root) / version
        stage.mkdir()
        with gdal.BuildVRT(str(scratch / "dem.vrt"), [str(tile) for tile in tiles], VRTNodata=ELEVATION_NODATA) as dem:
            build_archives(dem, str(trees), land, stage, scratch, version, bounds)
        files = {path.name: fingerprint(path) for path in sorted(stage.iterdir())}
        manifest = {
            "version": version, "bounds_wgs84": bounds, "zooms": list(ZOOMS), "files": files,
            "dem": {"release": "Copernicus DEM GLO-90 2021", "bucket": BUCKET, "tile_count": len(tiles)},
            "reference": reference.name, "layers": METADATA,
            "elapsed_seconds": round(time.monotonic() - start, 2),
        }
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        stage.rename(destination)
    print(f"Built {destination} in {manifest['elapsed_seconds']} seconds", flush=True)
    for name, info in files.items():
        print(f"{name}: {info['bytes']:,} bytes")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", type=version_name, required=True)
    parser.add_argument("--bounds", type=coverage, default=DEFAULT_BOUNDS)
    args = parser.parse_args()
    root = args.output.expanduser().resolve()
    if any((path / ".git").exists() for path in (root, *root.parents)):
        parser.error("Terrain data must live outside Git working trees")
    gdal.UseExceptions()
    gdal.SetConfigOption("GDAL_NUM_THREADS", "2")
    gdal.SetConfigOption("VRT_NUM_THREADS", "2")
    gdal.SetCacheMax(128 * 1024 * 1024)
    build(args.reference.expanduser(), root, args.version, args.bounds)


if __name__ == "__main__":
    main()
