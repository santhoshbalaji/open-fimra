"""Read bounded optical scene windows and derive public imagery evidence."""

import io
import json
import math
import re
import time
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen

import numpy as np
from osgeo import gdal, ogr
from PIL import Image
from shapely import get_parts, make_valid, set_precision, union_all
from shapely.errors import GEOSException
from shapely.geometry import box, mapping, shape

from context_raster import spatial_reference
from publication_rows import compact, utc_text

SETTINGS_VERSION = 1
CODE_VERSION = "optical-crops-v1"
SIDE = 512
MIN_CLEAR = .70
MIN_DNBR = .15
MAX_VECTOR_BYTES = 20_000
MIRRORS = {
    "sentinel-2-c1-l2a": (
        "https://earth-search.aws.element84.com/v1", "e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com",
        "/sentinel-2-c1-l2a/",
    ),
    "landsat-c2-l2": (
        "https://planetarycomputer.microsoft.com/api/stac/v1", "landsateuwest.blob.core.windows.net",
        "/landsat-c2/",
    ),
}
SENTINEL, LANDSAT = MIRRORS
RGB = ("red", "green", "blue")
NBR = ("nir08", "swir22")
QUALITY = {SENTINEL: ("scl",), LANDSAT: ("qa_pixel", "qa_radsat", "qa_aerosol")}
SAS = "https://planetarycomputer.microsoft.com/api/sas/v1/token/landsateuwest/landsat-c2"
ITEM_ID = re.compile(r"[a-zA-Z0-9_-]{1,160}")


class OpticalUnavailable(RuntimeError):
    """A remote scene or its required metadata is unavailable."""


class OpticalTimeout(OpticalUnavailable):
    """The current publication has used its remote time allowance."""


@dataclass(frozen=True)
class Grid:
    bounds: tuple
    width: int
    height: int

    @classmethod
    def around(cls, bounds):
        west, south, east, north = bounds
        metres_east = 111_320 * math.cos(math.radians((south + north) / 2))
        if not (-180 < west < east < 180 and -85 < south < north < 85):
            return None
        # 300 m on each side. A single crop cannot span more than 25 km.
        w, h = (east - west) * metres_east + 600, (north - south) * 111_320 + 600
        if max(w, h) > 25_000:
            return None
        pixels = min(SIDE, math.ceil(max(w, h) / 20))
        bbox = (west - 300 / metres_east, south - 300 / 111_320,
                east + 300 / metres_east, north + 300 / 111_320)
        return cls(tuple(round(value, 6) for value in bbox),
                   max(1, round(w * pixels / max(w, h))), max(1, round(h * pixels / max(w, h))))

    def near(self, other):
        metres_east = 111_320 * math.cos(math.radians((self.bounds[1] + self.bounds[3]) / 2))
        return all(abs(a - b) * factor <= 90 for a, b, factor in
                   zip(self.bounds, other.bounds, (metres_east, 111_320) * 2))

    @property
    def transform(self):
        west, south, east, north = self.bounds
        return west, (east - west) / self.width, 0, north, 0, (south - north) / self.height


@dataclass
class Sample:
    rgb: np.ndarray
    clear: np.ndarray
    land: np.ndarray
    read_at: str

    @property
    def share(self):
        return float(self.clear.mean())


def scene_record(item):
    props, collection = item["properties"], item["collection"]
    if collection == SENTINEL:
        baseline = props["s2:processing_baseline"]
    else:
        # The USGS product ID includes the processing date. The STAC ID omits it.
        baseline = urlsplit(item["assets"]["red"]["href"]).path.split("/")[-2]
        if props["landsat:collection_number"] != "02" or not re.fullmatch(r"LC0[89]_L2S[PR]_[0-9_]+T[12]", baseline):
            raise ValueError("Unsupported Landsat product")
    if not isinstance(baseline, str) or not 0 < len(baseline) <= 100:
        raise ValueError("Invalid processing baseline")
    observed = datetime.fromisoformat(props["datetime"])
    if observed.tzinfo is None or not ITEM_ID.fullmatch(item["id"]):
        raise ValueError("Invalid scene metadata")
    return {"collection": collection, "item_id": item["id"], "acquired_at": utc_text(observed),
            "processing_baseline": baseline}


class OpticalSource:
    def __init__(self, deadline):
        self.deadline = deadline
        self.sas = None

    def timeout(self):
        remaining = self.deadline - time.monotonic()
        if remaining < 1:
            raise OpticalTimeout
        return max(1, min(8, int(remaining)))

    def json(self, url):
        try:
            with urlopen(url, timeout=self.timeout()) as response:
                data = response.read(2_000_001)
            if len(data) > 2_000_000:
                raise OpticalUnavailable
            return json.loads(data)
        except (OSError, ValueError) as error:
            raise OpticalUnavailable from error

    def candidates(self, collection, grid, window, turn):
        stac = MIRRORS[collection][0]
        start, end = window
        query = urlencode({"collections": collection, "bbox": ",".join(map(str, grid.bounds)),
                           "datetime": f"{utc_text(start)}/{utc_text(end)}", "limit": 40})
        aoi = box(*grid.bounds)
        candidates = []
        for item in self.json(f"{stac}/search?{query}").get("features", []):
            try:
                props = item["properties"]
                if item["collection"] != collection or (
                    collection == LANDSAT and props["platform"] not in {"landsat-8", "landsat-9"}
                ):
                    continue
                record = scene_record(item)
                acquired = datetime.fromisoformat(record["acquired_at"])
                if not start <= acquired <= end or not aoi.intersects(box(*item["bbox"])):
                    continue
                if shape(item["geometry"]).intersection(aoi).area < MIN_CLEAR * aoi.area:
                    continue
                cloud = float(props.get("eo:cloud_cover", 100))
                candidates.append((cloud, abs((acquired - (start + (end - start) / 2)).total_seconds()),
                                   record["item_id"], item))
            except (AttributeError, GEOSException, KeyError, TypeError, ValueError, OverflowError):
                continue
        candidates.sort(key=lambda row: row[:3])
        # Start with the catalog's clearest scene and rotate the other slot
        # through the returned scenes. We rank usable crops by local coverage.
        if len(candidates) <= 2:
            return [row[3] for row in candidates]
        return [candidates[0][3], candidates[1 + turn % (len(candidates) - 1)][3]]

    def item(self, record):
        stac = MIRRORS[record["collection"]][0]
        item = self.json(f"{stac}/collections/{record['collection']}/items/{quote(record['item_id'], safe='')}")
        try:
            current = scene_record(item)
            if current == {key: record[key] for key in current}:
                return item
        except (KeyError, ValueError, TypeError):
            pass
        raise OpticalUnavailable

    def window(self, item, band, grid, *, reflectance=False):
        collection = item["collection"]
        _, host, prefix = MIRRORS[collection]
        asset = item["assets"][band]
        url = urlsplit(asset["href"])
        if (url.scheme != "https" or url.netloc != host or url.query or url.fragment
                or not url.path.startswith(prefix) or not url.path.lower().endswith(".tif")
                or "profile=cloud-optimized" not in asset["type"]):
            raise OpticalUnavailable
        href = url.geturl()
        if collection == LANDSAT:
            if self.sas is None:
                token = self.json(SAS)["token"]
                if not isinstance(token, str) or not token or "sig=" not in token or len(token) > 2048:
                    raise OpticalUnavailable
                self.sas = token
            href = f"{href}?{self.sas}"
        # GTiff via /vsicurl uses range reads. Disallow directory/sidecar
        # fetches and require an actual partial response before opening it.
        try:
            with urlopen(Request(href, headers={"Range": "bytes=0-15"}), timeout=self.timeout()) as response:
                if response.status != 206 or not response.headers.get("Content-Range", "").startswith("bytes 0-15/"):
                    raise OpticalUnavailable
        except OSError as error:
            raise OpticalUnavailable from error
        raster = None
        try:
            with gdal.config_options({
                "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "GDAL_HTTP_MAX_RETRY": "0",
                "GDAL_HTTP_TIMEOUT": str(self.timeout()), "GDAL_HTTP_CONNECTTIMEOUT": str(self.timeout()),
                "GDAL_PAM_ENABLED": "NO", "CPL_VSIL_CURL_USE_HEAD": "YES",
            }), gdal.quiet_errors():
                raster = gdal.OpenEx("/vsicurl/" + href, gdal.OF_RASTER, allowed_drivers=["GTiff"])
                data = aligned_window(raster, grid)
        except RuntimeError as error:
            raise OpticalUnavailable from error
        finally:
            raster = None
            gdal.VSICurlClearCache()
        if reflectance:
            band = asset["raster:bands"][0]
            scale, offset = float(band["scale"]), float(band["offset"])
            if not (0 < scale < .01 and -1 < offset <= 0):
                raise OpticalUnavailable
            return data * scale + offset
        return np.nan_to_num(data, nan=65535).astype(np.uint16)

    def sample(self, item, grid, read_at):
        collection = item["collection"]
        qa, *extras = QUALITY[collection]
        # Screen on QA first so very cloudy or tiled-edge scenes use fewer reads.
        values = self.window(item, qa, grid)
        clear, water = qa_mask(collection, values)
        if clear.mean() < MIN_CLEAR:
            return None
        rgb = np.array([self.window(item, key, grid, reflectance=True) for key in RGB])
        clear &= np.isfinite(rgb).all(axis=0)
        clear &= ~haze_mask(rgb)
        if extras:
            saturation, aerosol = (self.window(item, key, grid) for key in extras)
            clear &= (saturation == 0) & ((aerosol >> 6) != 3)
        return Sample(rgb, clear, clear & ~water, read_at) if clear.mean() >= MIN_CLEAR else None

    def nbr(self, item, grid, sample):
        nir, swir = (self.window(item, key, grid, reflectance=True) for key in NBR)
        total = nir + swir
        valid = sample.land & (nir >= 0) & (swir >= 0) & (total >= .05)
        return np.divide(nir - swir, total, out=np.full_like(nir, np.nan), where=valid)


def aligned_window(raster, grid):
    if raster is None or raster.RasterCount != 1:
        raise OpticalUnavailable
    crop = gdal.Warp("", raster, format="MEM", outputBounds=grid.bounds, dstSRS="EPSG:4326",
                     width=grid.width, height=grid.height, resampleAlg="near", overviewLevel="NONE",
                     outputType=gdal.GDT_Float32, dstNodata=float("nan"))
    if crop is None:
        raise OpticalUnavailable
    return crop.ReadAsArray()


def qa_mask(collection, qa):
    if collection == SENTINEL:
        contaminated = np.isin(qa, [3, 8, 9, 10, 11])
        clear, water = np.isin(qa, [4, 5, 6]), qa == 6
    else:
        contaminated = ((qa & 0b111110) != 0) | (((qa >> 8) & 3) >= 2)
        clear, water = ((qa & 1) == 0) & (qa != 65535), (qa & 128) != 0
    # Buffer contaminated QA pixels one analysis cell on every side.
    rows, cols = qa.shape
    padded = np.pad(contaminated, 1)
    for y in range(3):
        for x in range(3):
            clear &= ~padded[y:y + rows, x:x + cols]
    return clear, water


def haze_mask(rgb):
    red, _, blue = rgb
    # A conservative blue-brightness screen for light-scattering aerosols
    # over land. It can also mask bright surfaces and miss dark smoke.
    return (blue > .12) & (blue > .85 * red) & (blue - .5 * red > .08)


def webp(sample):
    visible = np.nan_to_num(sample.rgb, nan=0)
    rgb = np.rint(np.sqrt(np.clip(visible / .30, 0, 1)) * 255).astype(np.uint8)
    out = io.BytesIO()
    Image.fromarray(np.dstack((*rgb, sample.clear.astype(np.uint8) * 255))).save(
        out, format="WEBP", quality=75, method=4, exact=False)
    return out.getvalue()


def burn_scar(before, after, grid):
    delta = before - after
    overlap = float(np.isfinite(delta).mean())
    if overlap < MIN_CLEAR:
        return None, None
    scar = (delta >= MIN_DNBR).astype(np.uint8)
    raster = gdal.GetDriverByName("MEM").Create("", grid.width, grid.height, 1, gdal.GDT_Byte)
    raster.SetGeoTransform(grid.transform)
    band = raster.GetRasterBand(1)
    band.WriteArray(scar)
    vector = ogr.GetDriverByName("MEM").CreateDataSource("")
    layer = vector.CreateLayer("scar", spatial_reference(4326), ogr.wkbPolygon)
    if gdal.Polygonize(band, band, layer, -1) != 0:
        raise OpticalUnavailable
    pixel_area = abs(grid.transform[1] * grid.transform[5])
    polygons = [shape(json.loads(feature.GetGeometryRef().ExportToJson())) for feature in layer
                if feature.GetGeometryRef().GetArea() >= 8.99 * pixel_area]
    area = union_all([part for polygon in polygons for part in get_parts(make_valid(polygon))
                      if part.geom_type == "Polygon"])
    if area.is_empty:
        return round(overlap, 4), None
    for tolerance in (1, 2, 4, 8):
        result = set_precision(area.simplify(tolerance * max(grid.transform[1], -grid.transform[5])), .00001)
        if result.is_empty:
            break
        geometries = [mapping(part) for part in get_parts(result) if part.geom_type == "Polygon"]
        encoded = (compact({"type": "GeometryCollection", "geometries": geometries}) + "\n").encode()
        if geometries and len(encoded) <= MAX_VECTOR_BYTES:
            return round(overlap, 4), encoded
    return None, None
