"""Build immutable, private reference rasters for detection footprints."""

import argparse
import json
import math
from pathlib import Path
import platform
import shutil
import tempfile
import time
from zipfile import ZipFile

import numpy as np
from osgeo import gdal, osr

from context_raster import (
    CLASSES, CONTEXT_SCHEMA, FLAT, FLAT_SLOPE, FRACTION_SCALE, LAND_COVER, METRIC_CRS,
    SETTLEMENT_CONTEXT_SCHEMA, SETTLEMENT_NODATA, SETTLEMENT_STEP, SETTLEMENTS,
    TERRAIN, TERRAIN_NODATA, context_path, east_ground_scale, spatial_reference,
)
from publication_rights import GHSL_SOURCE
from reference import coverage, output_root, version_name, write_json
from sources import download, fingerprint, now
from terrain_dem import BUCKET, DEM_CREDIT, DEM_LICENCE, DEM_NOTICE, dem_tiles, tile_inventory as dem_inventory
from tree_cover import ATTRIBUTION, GRID, downloaded_tiles, grid_extent, tile_inventory

DEM_SOURCE = "https://copernicus-dem-30m.s3.amazonaws.com/readme.html"
TILED = ["TILED=YES", "COMPRESS=ZSTD", "ZSTD_LEVEL=3", "PREDICTOR=2", "SPARSE_OK=YES", "BIGTIFF=YES"]
SAMPLING_TILES = TILED + ["BLOCKXSIZE=128", "BLOCKYSIZE=128"]
BLOCK = 512
GHSL_PRODUCT = "GHS_BUILT_S_E2020_GLOBE_R2023A_54009_100"
GHSL_RELEASE = f"{GHSL_PRODUCT}_V1_0"
GHSL_ARCHIVE = ("https://jeodpp.jrc.ec.europa.eu/ftp/jrc-opendata/GHSL/GHS_BUILT_S_GLOBE_R2023A/"
                f"{GHSL_PRODUCT}/V1-0/{GHSL_RELEASE}.zip")
GHSL_MIN_BUILT_M2 = 100
GHSL_NODATA = 65535


def metric_extent(bounds, step, *, inward=False):
    projection = osr.CoordinateTransformation(spatial_reference(4326), spatial_reference(METRIC_CRS))
    west, south, east, north = bounds
    x0, y0, _ = projection.TransformPoint(west, south)
    x1, y1, _ = projection.TransformPoint(east, north)
    lower, upper = (math.ceil, math.floor) if inward else (math.floor, math.ceil)
    return lower(x0 / step) * step, lower(y0 / step) * step, upper(x1 / step) * step, upper(y1 / step) * step


def derivatives(z, east_step, north_step):
    """Horn's 3 × 3 derivatives, keeping voids and their one-cell halo unknown."""
    nw, n, ne = z[:-2, :-2], z[:-2, 1:-1], z[:-2, 2:]
    w, center, e = z[1:-1, :-2], z[1:-1, 1:-1], z[1:-1, 2:]
    sw, s, se = z[2:, :-2], z[2:, 1:-1], z[2:, 2:]
    dx = (ne + 2 * e + se - nw - 2 * w - sw) / (8 * east_step)
    dy = (nw + 2 * n + ne - sw - 2 * s - se) / (8 * north_step)
    slope = np.rad2deg(np.arctan(np.hypot(dx, dy)))
    aspect = np.rad2deg(np.arctan2(-dx, -dy)) % 360
    valid = np.isfinite(nw + n + ne + w + center + e + sw + s + se)
    return (
        np.where(valid, np.rint(slope * 100), TERRAIN_NODATA).astype(np.int16),
        np.where(valid, np.where(slope < FLAT_SLOPE, FLAT, np.rint(aspect * 10) % 3600),
                 TERRAIN_NODATA).astype(np.int16),
    )


def write_terrain(dem, path, bounds):
    step = 90
    west, south, east, north = metric_extent(bounds, step)
    with gdal.Warp("", dem, format="VRT", srcSRS="EPSG:4326", dstSRS=f"EPSG:{METRIC_CRS}",
                   outputBounds=(west - step, south - step, east + step, north + step),
                   xRes=step, yRes=step, dstNodata=float("nan"), resampleAlg="bilinear",
                   outputType=gdal.GDT_Float32, warpMemoryLimit=64, overviewLevel="NONE") as projected:
        width, height = projected.RasterXSize - 2, projected.RasterYSize - 2
        inverse = osr.CoordinateTransformation(spatial_reference(METRIC_CRS), spatial_reference(4326))
        latitudes = [p[1] for p in inverse.TransformPoints([(0, north - (row + .5) * step) for row in range(height)])]
        scale = east_ground_scale(latitudes)[:, None]
        with gdal.GetDriverByName("GTiff").Create(
            str(path), width, height, 3, gdal.GDT_Int16,
            options=SAMPLING_TILES,
        ) as target:
            target.SetGeoTransform((west, step, 0, north, 0, -step))
            target.SetSpatialRef(spatial_reference(METRIC_CRS))
            target.SetMetadataItem("ATTRIBUTION", DEM_CREDIT)
            for i, (description, unit, factor) in enumerate((
                ("Surface elevation above EGM2008", "m", 1),
                ("Horn slope", "degree", .01),
                ("Downslope aspect from true north (raw -1 for flat)", "degree", .1),
            ), start=1):
                band = target.GetRasterBand(i)
                band.SetNoDataValue(TERRAIN_NODATA)
                band.SetDescription(description)
                band.SetUnitType(unit)
                band.SetScale(factor)
            for row in range(0, height, BLOCK):
                rows = min(BLOCK, height - row)
                across = scale[row:row + rows]
                for col in range(0, width, BLOCK):
                    cols = min(BLOCK, width - col)
                    z = projected.ReadAsArray(col, row, cols + 2, rows + 2)
                    center = z[1:-1, 1:-1]
                    if not np.isfinite(center).any():
                        continue
                    slope, aspect = derivatives(z, step * across, step / across)
                    elevation = np.where(np.isfinite(center), np.rint(center), TERRAIN_NODATA).astype(np.int16)
                    target.WriteArray(np.stack((elevation, slope, aspect)), col, row)
                if height > 10 * BLOCK and row // BLOCK % 10 == 9:
                    print(f"Terrain grid: {row + rows:,}/{height:,} rows", flush=True)


def aggregate_classes(data):
    """Count each class per native 10 × 10 block. Group unknown pixels in bin zero."""
    height, width = data.shape
    class_count = len(CLASSES) + 1
    classes = np.zeros(256, dtype=np.uint8)
    classes[list(CLASSES)] = np.arange(1, class_count)
    block_rows, block_cols = height // 10, width // 10
    row_offset = np.arange(height) // 10 * block_cols * class_count
    col_offset = np.arange(width) // 10 * class_count
    indices = row_offset[:, None] + classes[data]
    indices += col_offset
    counts = np.bincount(indices.ravel(), minlength=block_rows * block_cols * class_count)
    return counts.reshape(block_rows, block_cols, class_count)[:, :, 1:].transpose(2, 0, 1).astype(np.uint8)


def write_land_cover(path, bounds, scratch):
    west, south, east, north = extent = grid_extent(bounds, 1200)
    sources, tiles, absent = tile_inventory(extent, scratch)
    intermediate = scratch / "worldcover-angular.tif"
    wgs84 = spatial_reference(4326)
    with gdal.GetDriverByName("GTiff").Create(
        str(intermediate), east - west, north - south, len(CLASSES), gdal.GDT_Byte, options=TILED,
    ) as coarse:
        coarse.SetGeoTransform((west * GRID, GRID, 0, north * GRID, 0, -GRID))
        coarse.SetSpatialRef(wgs84)
        for lon, lat, key, download_path, source in downloaded_tiles(tiles, scratch):
            print(f"WorldCover classes: {key.rsplit('/', 1)[-1]}", flush=True)
            sources.append(source)
            x0, x1 = max(west, lon * 1200), min(east, (lon + 3) * 1200)
            y0, y1 = max(south, lat * 1200), min(north, (lat + 3) * 1200)
            with gdal.Open(str(download_path)) as native:
                expected = (lon, GRID / 10, 0, lat + 3, 0, -GRID / 10)
                if ((native.RasterXSize, native.RasterYSize) != (36000, 36000)
                        or not np.allclose(native.GetGeoTransform(), expected, rtol=0, atol=1e-10)
                        or native.GetRasterBand(1).GetNoDataValue() != 0 or not native.GetSpatialRef().IsSame(wgs84)):
                    raise ValueError(f"Unexpected WorldCover grid: {key}")
                for offset in range(0, y1 - y0, 128):
                    rows = min(128, y1 - y0 - offset)
                    values = native.ReadAsArray((x0 - lon * 1200) * 10, ((lat + 3) * 1200 - y1 + offset) * 10,
                                                (x1 - x0) * 10, rows * 10)
                    coarse.WriteArray(aggregate_classes(values), x0 - west, north - y1 + offset)
    print("Projecting WorldCover fractions onto the 100 m equal-area grid", flush=True)
    with gdal.Translate("", str(intermediate), format="VRT", outputType=gdal.GDT_UInt16,
                        scaleParams=[[0, 100, 0, FRACTION_SCALE]] * len(CLASSES)) as scaled:
        with gdal.Warp(str(path), scaled, format="GTiff", dstSRS=f"EPSG:{METRIC_CRS}",
                       outputBounds=metric_extent(bounds, 100, inward=True), xRes=100, yRes=100,
                       resampleAlg="average", warpMemoryLimit=96, creationOptions=SAMPLING_TILES) as raster:
            raster.SetMetadataItem("ATTRIBUTION", ATTRIBUTION)
            for i, code in enumerate(CLASSES, start=1):
                band = raster.GetRasterBand(i)
                band.SetDescription(f"WorldCover class {code}")
                band.SetScale(1 / FRACTION_SCALE)
    return {
        "title": "ESA WorldCover 2021 v200", "source": "https://esa-worldcover.org/en/data-access",
        "citation_url": "https://doi.org/10.5281/zenodo.7254221",
        "license": "CC BY 4.0", "license_url": "https://creativecommons.org/licenses/by/4.0/",
        "attribution": ATTRIBUTION, "inputs": sources, "unlisted_tiles": absent, "class_codes": CLASSES,
        "grid_metres": 100, "units": "basis points of cell area; residual is unmapped",
        "method": "Count native classes in 10 × 10 blocks, average onto the equal-area grid",
    }


def write_settlement_mask(native, path, bounds):
    step = SETTLEMENT_STEP
    options = ["TILED=YES", "COMPRESS=ZSTD", "ZSTD_LEVEL=3", "BLOCKXSIZE=128", "BLOCKYSIZE=128", "NBITS=2"]
    # Max preserves qualifying native cells when the source and target grids
    # do not line up. The result is an outward approximation of their edges.
    with gdal.Warp("", native, format="VRT", dstSRS=f"EPSG:{METRIC_CRS}",
                   outputBounds=metric_extent(bounds, step, inward=True), xRes=step, yRes=step,
                   srcNodata=GHSL_NODATA, dstNodata=GHSL_NODATA, resampleAlg="max",
                   warpMemoryLimit=64, overviewLevel="NONE") as projected:
        width, height = projected.RasterXSize, projected.RasterYSize
        with gdal.GetDriverByName("GTiff").Create(str(path), width, height, 1, gdal.GDT_Byte, options=options) as target:
            target.SetGeoTransform(projected.GetGeoTransform())
            target.SetSpatialRef(projected.GetSpatialRef())
            target.SetMetadataItem("ATTRIBUTION", GHSL_SOURCE["credit"])
            band = target.GetRasterBand(1)
            band.SetNoDataValue(SETTLEMENT_NODATA)
            band.SetDescription("Built-up surface threshold mask (0 below threshold, 1 at or above, 3 unknown)")
            for row in range(0, height, BLOCK):
                for col in range(0, width, BLOCK):
                    values = projected.ReadAsArray(col, row, min(BLOCK, width - col), min(BLOCK, height - row))
                    mask = np.where(values == GHSL_NODATA, SETTLEMENT_NODATA, values >= GHSL_MIN_BUILT_M2)
                    band.WriteArray(mask.astype(np.uint8), col, row)


def write_settlements(path, bounds, scratch):
    archive_path = scratch / "ghsl.zip"
    print(f"Downloading {GHSL_RELEASE}", flush=True)
    source = download(GHSL_ARCHIVE, archive_path, 3 * 1024**3)
    raster_path = scratch / f"{GHSL_RELEASE}.tif"
    with ZipFile(archive_path) as archive:
        member, = [entry for entry in archive.infolist() if Path(entry.filename).name == raster_path.name]
        with archive.open(member) as stream, raster_path.open("wb") as output:
            shutil.copyfileobj(stream, output, length=1024**2)
    archive_path.unlink()
    with gdal.Open(str(raster_path)) as native:
        band = native.GetRasterBand(1)
        _, dx, rx, _, ry, dy = native.GetGeoTransform()
        if (native.RasterCount, dx, rx, ry, dy, band.DataType, band.GetNoDataValue()) != (
            1, 100, 0, 0, -100, gdal.GDT_UInt16, GHSL_NODATA,
        ) or native.GetSpatialRef().GetAttrValue("PROJECTION") != "Mollweide":
            raise ValueError(f"Unexpected GHSL source grid: {GHSL_RELEASE}")
        print("Clipping and thresholding the GHSL built-up surface", flush=True)
        write_settlement_mask(native, path, bounds)
    return GHSL_SOURCE | {
        "release": GHSL_RELEASE, "epoch": 2020, "inputs": [source],
        "grid_metres": SETTLEMENT_STEP, "threshold_built_m2": GHSL_MIN_BUILT_M2,
        "method": "Clip and regrid 100 m built-up surface using maximum resampling, then threshold to a 2-bit mask",
    }


def write_base_layers(root, stage, scratch, terrain_version, bounds, relief, source):
    inventory_bounds = tuple(source["bounds_wgs84"])
    if source["version"] != terrain_version or source["dem"]["bucket"] != BUCKET:
        raise ValueError(f"Unexpected GLO-90 relief manifest: {relief}")
    if any((bounds[0] < inventory_bounds[0], bounds[1] < inventory_bounds[1],
            bounds[2] > inventory_bounds[2], bounds[3] > inventory_bounds[3])):
        raise ValueError("The requested bounds must be within the relief manifest")
    cache = root / "context-inputs" / "copernicus-glo90"
    index, names = dem_inventory(cache, inventory_bounds)
    if len(names) != source["dem"]["tile_count"]:
        raise ValueError("The Copernicus index no longer matches the relief manifest's tile count")
    tiles = dem_tiles(cache, bounds)
    vrt = scratch / "dem.vrt"
    print("Mosaicking GLO-90 and computing metric terrain derivatives", flush=True)
    with gdal.BuildVRT(str(vrt), [str(tile) for tile in tiles], VRTNodata=TERRAIN_NODATA) as dem:
        write_terrain(dem, stage / TERRAIN, bounds)
    worldcover = write_land_cover(stage / LAND_COVER, bounds, scratch)
    return {
        "terrain": {
            "title": source["dem"]["release"], "source": DEM_SOURCE, "bucket": BUCKET,
            "license": "Copernicus DEM GLO-30/GLO-90 licence", "license_url": DEM_LICENCE,
            "attribution": DEM_CREDIT, "notice": DEM_NOTICE,
            "relief_manifest": {"version": terrain_version, **fingerprint(relief)},
            "tile_index": {"url": f"{BUCKET}/tileList.txt", **fingerprint(index)},
            "inputs": [{"url": f"{BUCKET}/{tile.stem}/{tile.name}", **fingerprint(tile)} for tile in tiles],
            "vertical_datum": "EGM2008", "grid_metres": 90, "flat_below_degrees": FLAT_SLOPE,
            "method": "Mosaic first, then bilinear resampling and Horn 3 × 3 with local ground scale",
        },
        "worldcover": worldcover,
    }


def build(root, version, terrain_version, bounds=None, *, settlements=False, base_version=None):
    start = time.monotonic()
    if base_version:
        base_path, base = context_path(root, base_version)
        if bounds and bounds != tuple(base["bounds_wgs84"]):
            raise ValueError("The copied terrain and land cover must use the base context bounds")
        bounds = tuple(base["bounds_wgs84"])
    else:
        relief = root / "terrain" / terrain_version / "manifest.json"
        source = json.loads(relief.read_text())
        bounds = bounds or tuple(source["bounds_wgs84"])
    destination = root / "context" / version
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists() or destination.is_symlink():
        raise ValueError(f"Footprint context reference already exists: {destination}")
    with tempfile.TemporaryDirectory(prefix=f".{version}-", dir=destination.parent) as temporary:
        stage = Path(temporary) / version
        stage.mkdir()
        scratch = Path(temporary) / "scratch"
        scratch.mkdir()
        if base_version:
            for name in (TERRAIN, LAND_COVER):
                (stage / name).hardlink_to(base_path / name)
            layers = {key: base[key] for key in ("terrain", "worldcover")}
            layers["base_context"] = {"version": base_version, **fingerprint(base_path / "manifest.json")}
        else:
            layers = write_base_layers(root, stage, scratch, terrain_version, bounds, relief, source)
        if settlements:
            layers["ghsl"] = write_settlements(stage / SETTLEMENTS, bounds, scratch)
        files = {path.name: fingerprint(path) for path in sorted(stage.iterdir())}
        if base_version and any(files[name] != base["files"][name] for name in (TERRAIN, LAND_COVER)):
            raise ValueError(f"Base footprint context rasters do not match the manifest: {base_path}")
        manifest = {
            "schema_version": SETTLEMENT_CONTEXT_SCHEMA if settlements else CONTEXT_SCHEMA,
            "version": version, "built_at": now(), "bounds_wgs84": bounds,
            "projection": f"EPSG:{METRIC_CRS}",
            "tools": {"python": platform.python_version(), "gdal": gdal.VersionInfo("RELEASE_NAME"),
                      "proj": [osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro()],
                      "numpy": np.__version__},
            **layers, "files": files,
            "elapsed_seconds": round(time.monotonic() - start, 2),
        }
        write_json(stage / "manifest.json", manifest)
        stage.rename(destination)
    print(f"Built {destination} in {manifest['elapsed_seconds']:.1f} seconds", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", type=version_name, required=True)
    parser.add_argument("--terrain-version", type=version_name, default="india-v1")
    parser.add_argument("--bounds", type=coverage, help="build a pilot within the relief manifest's bounds")
    parser.add_argument("--with-settlements", action="store_true", help="add the GHSL settlement mask")
    parser.add_argument("--base-context-version", type=version_name, help="reuse terrain and land cover from this build")
    args = parser.parse_args()
    gdal.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(128 * 1024**2)
    for key, value in (("GDAL_NUM_THREADS", "1"), ("VRT_NUM_THREADS", "1"), ("PROJ_NETWORK", "OFF")):
        gdal.SetConfigOption(key, value)
    build(output_root(), args.version, args.terrain_version, args.bounds,
          settlements=args.with_settlements, base_version=args.base_context_version)


if __name__ == "__main__":
    main()
