"""Build only the allowlisted Natural Earth physical layers and ETOPO relief."""
import json
import math
import time
from zipfile import ZipFile

import shapely
from osgeo import gdal, osr

from sources import download

# Output name: (Natural Earth layer, archive release, output geometry dimension).
VECTORS = {
    "land": ("land", "5.1.1", 2),
    "coastline": ("coastline", "5.1.1", 1),
    "rivers": ("rivers_lake_centerlines", "5.0.0", 1),
    "lakes": ("lakes", "5.0.0", 2),
    "physical-labels": ("geography_regions_points", "5.0.0", 0),
}
LAND_LABELS = {"basin", "coast", "continent", "delta", "desert", "gorge", "island", "island group",
               "isthmus", "pen/cape", "plain", "plateau", "range/mtn", "valley", "wetlands"}
MARINE_LABELS = {"bay", "gulf", "ocean", "sea", "strait"}
NATURAL_EARTH = "https://naturalearth.s3.amazonaws.com"
ETOPO = ("https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO2022/data/60s/"
         "60s_bed_elev_gtif/ETOPO_2022_v1_60s_N90W180_bed.tif")
HILLSHADE = "public/hillshade.png"
PLACEMENT = "public/hillshade.json"
HILLSHADE_METRES = 2000


def spatial_ref(epsg):
    ref = osr.SpatialReference()
    ref.ImportFromEPSG(epsg)
    ref.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return ref


def hillshade_grid(bounds):
    west, south, east, north = bounds
    to_map = osr.CoordinateTransformation(spatial_ref(4326), spatial_ref(3857))
    xmin, ymin, _ = to_map.TransformPoint(west, south)
    xmax, ymax, _ = to_map.TransformPoint(east, north)
    step = HILLSHADE_METRES
    return (math.floor(xmin / step) * step, math.floor(ymin / step) * step,
            math.ceil(xmax / step) * step, math.ceil(ymax / step) * step)


def image_placement(extent):
    xmin, ymin, xmax, ymax = extent
    to_earth = osr.CoordinateTransformation(spatial_ref(3857), spatial_ref(4326))
    return {
        "crs": "EPSG:3857",
        "bounds": list(extent),
        "pixel_size_metres": HILLSHADE_METRES,
        "coordinates": [list(to_earth.TransformPoint(x, y)[:2])
                        for x, y in ((xmin, ymax), (xmax, ymax), (xmax, ymin), (xmin, ymin))],
    }


def components(geometry, dimension):
    if geometry.is_empty:
        return
    if geometry.geom_type.startswith(("Multi", "GeometryCollection")):
        for part in geometry.geoms:
            yield from components(part, dimension)
    elif shapely.get_dimensions(geometry) == dimension:
        yield geometry


def vector_features(archive, bounds, dimension, label_classes=None):
    with gdal.OpenEx("/vsizip/" + str(archive), gdal.OF_VECTOR) as source:
        layer = source.GetLayer()
        if not layer.GetSpatialRef().IsSame(spatial_ref(4326)):
            raise ValueError(f"Expected a WGS 84 Natural Earth layer: {archive.name}")
        layer.SetSpatialFilterRect(*bounds)
        extent = shapely.box(*bounds)
        for feature in layer:
            if label_classes and (feature.GetField("featurecla") or "").lower() not in label_classes:
                continue
            geometry = feature.GetGeometryRef()
            if geometry is None:
                continue
            shape = shapely.from_wkb(bytes(geometry.ExportToWkb()))
            if not shape.is_valid:
                shape = shapely.make_valid(shape)
            clipped = shapely.intersection(shape, extent)
            parts = list(components(clipped, dimension))
            if not parts:
                continue
            combine = (shapely.MultiPoint, shapely.MultiLineString, shapely.MultiPolygon)[dimension]
            geometry = parts[0] if len(parts) == 1 else combine(parts)
            if not geometry.is_valid:
                geometry = shapely.unary_union(parts)
            geometry = shapely.set_precision(geometry, 0.00001)
            if geometry.is_empty:
                continue
            if label_classes:
                geometry = shapely.set_precision(geometry.representative_point(), 0.00001)
            elif dimension == 2:
                geometry = shapely.orient_polygons(geometry)
            properties = {}
            for key in ("name_en", "name", "scalerank", "labelrank"):
                if feature.GetFieldIndex(key) >= 0 and (value := feature.GetField(key)) is not None:
                    properties[key] = value
            if (dimension == 0 or label_classes) and not (properties.get("name_en") or properties.get("name")):
                continue
            yield {"type": "Feature", "geometry": json.loads(shapely.to_geojson(geometry)),
                   "properties": properties}


def build_vectors(bounds, output, scratch):
    start = time.monotonic()
    inputs = []
    def read_layer(layer, release, dimension, label_classes=None):
        archive = scratch / f"ne_10m_{layer}.zip"
        print(f"Natural Earth: {layer}", flush=True)
        source = download(f"{NATURAL_EARTH}/{release}/10m_physical/{archive.name}", archive, 64 * 1024**2)
        with ZipFile(archive) as zip_file:
            source["layer_version"] = zip_file.read(f"ne_10m_{layer}.VERSION.txt").decode().strip()
        inputs.append(source)
        features = list(vector_features(archive, bounds, dimension, label_classes))
        archive.unlink()
        return features

    for name, layer in VECTORS.items():
        features = read_layer(*layer)
        if name == "physical-labels":
            features.extend(read_layer("geography_regions_polys", "5.0.0", 2, LAND_LABELS))
            features.extend(read_layer("geography_marine_polys", "5.1.1", 2, MARINE_LABELS))
        payload = {"type": "FeatureCollection", "features": features}
        (output / f"public/{name}.geojson").write_text(
            json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n",
            encoding="utf-8",
        )
    return {
        "title": "Natural Earth 1:10 million physical vectors",
        "source": "https://www.naturalearthdata.com/downloads/10m-physical-vectors/",
        "license": "Public domain",
        "license_url": "https://www.naturalearthdata.com/about/terms-of-use/",
        "attribution": "Made with Natural Earth.",
        "inputs": inputs,
        "steps": ["Select only physical layers, clip to coverage and retain names and display ranks",
                  "Label named landforms and marine areas using points on the clipped polygons",
                  "Write RFC 7946 GeoJSON on a 0.00001 degree grid"],
        "elapsed_seconds": round(time.monotonic() - start, 2),
    }


def build_hillshade(bounds, output, scratch):
    start = time.monotonic()
    print("ETOPO: 60 arc-second bedrock elevation", flush=True)
    path = scratch / "etopo.tif"
    source = download(ETOPO, path, 768 * 1024**2)
    west, south, east, north = bounds
    # Pad by several native cells before shading and projecting.
    with gdal.Open(str(path)) as dem, gdal.Translate(
        "", dem, format="MEM", projWin=[max(-180, west - 0.1), north + 0.1,
                                       min(180, east + 0.1), south - 0.1],
    ) as subset:
        with gdal.DEMProcessing(
            "", subset, "hillshade", format="MEM", alg="Horn", computeEdges=True,
            xscale=111195 * math.cos(math.radians((south + north) / 2)), yscale=111195,
            azimuth=315, altitude=45,
        ) as shade:
            extent = hillshade_grid(bounds)
            with gdal.Warp("", shade, format="MEM", dstSRS="EPSG:3857", outputBounds=extent,
                           xRes=HILLSHADE_METRES, yRes=HILLSHADE_METRES, resampleAlg="bilinear") as image:
                with gdal.config_option("GDAL_PAM_ENABLED", "NO"), gdal.Translate(
                    str(output / HILLSHADE), image, format="PNG", creationOptions=["ZLEVEL=9"],
                ):
                    pass
    path.unlink()
    (output / PLACEMENT).write_text(json.dumps(image_placement(extent), indent=2) + "\n", encoding="utf-8")
    return {
        "title": "NOAA NCEI ETOPO 2022 v1, 60 arc-second bedrock elevation",
        "source": "https://doi.org/10.25921/fd45-gt74",
        "license": "CC0 1.0",
        "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
        "attribution": "NOAA National Centers for Environmental Information, ETOPO 2022. Hillshade by Open FIMRA.",
        "inputs": [source],
        "steps": ["Crop to coverage with a 0.1 degree margin",
                  "Apply Horn hillshade at 315° azimuth and 45° altitude, with mid-latitude scaling",
                  "Warp to a snapped 2 km Web Mercator grid for a PNG image source"],
        "elapsed_seconds": round(time.monotonic() - start, 2),
    }


def build_basemap(bounds, output, scratch):
    return build_vectors(bounds, output, scratch), build_hillshade(bounds, output, scratch)
