"""Check the inventory, public asset schema and spatial coverage of a build."""
import json
import math

import numpy as np
import shapely
from osgeo import gdal

from basemap import HILLSHADE, HILLSHADE_METRES, PLACEMENT, VECTORS, hillshade_grid, image_placement, spatial_ref
from sources import fingerprint
from tree_cover import ACCURACY, GRID, NODATA, TREE, grid_extent

EXPECTED_FILES = {TREE, ACCURACY, HILLSHADE, PLACEMENT, *(f"public/{name}.geojson" for name in VECTORS)}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def verify_tree(path, bounds):
    west, south, east, north = grid_extent(bounds, 1200)
    with gdal.Open(str(path)) as raster:
        require(raster.GetMetadataItem("LAYOUT", "IMAGE_STRUCTURE") == "COG", "Tree cover is not a COG")
        require(raster.GetSpatialRef().IsSame(spatial_ref(4326)), "Tree cover must use WGS 84")
        require((raster.RasterXSize, raster.RasterYSize) == (east - west, north - south),
                "Unexpected tree cover dimensions")
        require(np.allclose(raster.GetGeoTransform(), (west * GRID, GRID, 0, north * GRID, 0, -GRID),
                            atol=1e-11, rtol=0), "Unexpected tree cover grid")
        require(raster.RasterCount == 1, "Expected a single tree cover band")
        band = raster.GetRasterBand(1)
        require(band.DataType == gdal.GDT_Byte and band.GetNoDataValue() == NODATA,
                "Expected byte tree cover with NoData 255")
        present = False
        for row in range(0, raster.RasterYSize, 256):
            values = band.ReadAsArray(0, row, raster.RasterXSize, min(256, raster.RasterYSize - row))
            valid = values != NODATA
            require(not np.any(values[valid] > 100), "Tree cover values exceed 100 percent")
            present = present or valid.any()
        require(present, "Tree cover has no observations")


def verify_vectors(output, bounds):
    west, south, east, north = bounds
    epsilon = 0.00001
    extent = shapely.box(west - epsilon, south - epsilon, east + epsilon, north + epsilon)
    for name, (_, _, dimension) in VECTORS.items():
        filename = f"public/{name}.geojson"
        data = read_json(output / filename)
        require(set(data) == {"type", "features"} and data["type"] == "FeatureCollection",
                f"Expected an RFC 7946 feature collection: {filename}")
        expected_type = ("Point", "LineString", "Polygon")[dimension]
        for feature in data["features"]:
            require(set(feature) == {"type", "properties", "geometry"} and feature["type"] == "Feature",
                    f"Unexpected feature fields: {filename}")
            properties = feature["properties"]
            for key, value in properties.items():
                allowed = ((key in {"name", "name_en"} and isinstance(value, str))
                           or (key in {"scalerank", "labelrank"} and type(value) is int))
                require(allowed, f"Unexpected public property: {filename}")
            geometry = feature["geometry"]
            require(set(geometry) == {"type", "coordinates"}, f"Unexpected public geometry fields: {filename}")
            shape = shapely.from_geojson(json.dumps(geometry))
            require(shape.geom_type in (expected_type, f"Multi{expected_type}") and not shape.has_z
                    and not shape.is_empty and shape.is_valid and extent.covers(shape),
                    f"Invalid or out-of-coverage physical geometry: {filename}")


def verify_hillshade(output, bounds):
    extent = hillshade_grid(bounds)
    metadata = read_json(output / PLACEMENT)
    expected = image_placement(extent)
    require(metadata.keys() == expected.keys()
            and metadata["crs"] == expected["crs"]
            and metadata["bounds"] == expected["bounds"]
            and metadata["pixel_size_metres"] == HILLSHADE_METRES
            and np.shape(metadata["coordinates"]) == (4, 2)
            and np.allclose(metadata["coordinates"], expected["coordinates"], atol=1e-9, rtol=0),
            "Unexpected hillshade placement")
    xmin, ymin, xmax, ymax = extent
    with gdal.Open(str(output / HILLSHADE)) as shade:
        require(shade.GetDriver().ShortName == "PNG" and shade.RasterCount == 1,
                "Hillshade must be a single-band PNG")
        require((shade.RasterXSize, shade.RasterYSize)
                == ((xmax - xmin) // HILLSHADE_METRES, (ymax - ymin) // HILLSHADE_METRES),
                "Unexpected hillshade dimensions")
        band = shade.GetRasterBand(1)
        require(band.DataType == gdal.GDT_Byte and band.ReadAsArray().any(), "Hillshade has no byte relief values")


def verify(output):
    entries = list(output.rglob("*"))
    require(not any(entry.is_symlink() for entry in entries), "Reference builds cannot contain symlinks")
    actual = {entry.relative_to(output).as_posix() for entry in entries if entry.is_file()}
    directories = {entry.relative_to(output).as_posix() for entry in entries if entry.is_dir()}
    require(actual == EXPECTED_FILES | {"manifest.json"} and directories == {"analysis", "public"}
            and len(entries) == len(actual) + len(directories), "Unexpected reference build contents")
    manifest = read_json(output / "manifest.json")
    require(manifest["schema_version"] == 1 and manifest["version"] == output.name, "Incorrect build version")
    require(set(manifest["files"]) == EXPECTED_FILES, "Manifest inventory does not match the build")
    for filename, checksum in manifest["files"].items():
        require(fingerprint(output / filename) == checksum, f"Checksum or size mismatch: {filename}")
    bounds = manifest["coverage_wgs84"]
    require(len(bounds) == 4 and all(math.isfinite(value) for value in bounds)
            and -180 <= bounds[0] < bounds[2] <= 180 and -85 <= bounds[1] < bounds[3] <= 85,
            "Invalid reference coverage")
    verify_tree(output / TREE, bounds)
    verify_vectors(output, bounds)
    verify_hillshade(output, bounds)
