"""Read small Sentinel-2 windows around a fire and draw them as pictures."""

import io
import json
import math
import re
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen

import numpy as np
from osgeo import gdal
from PIL import Image
from shapely.errors import GEOSException
from shapely.geometry import box, shape

from publication_rows import utc_text

SETTINGS_VERSION = 2
CODE_VERSION = "optical-crops-v2"
STAC = "https://earth-search.aws.element84.com/v1"
SENTINEL = "sentinel-2-c1-l2a"
HOST = "e84-earth-search-sentinel-data.s3.us-west-2.amazonaws.com"
WIDTH, HEIGHT = 640, 448
MIN_WIDTH_M, MAX_WIDTH_M, MARGIN_M = 5_000, 25_000, 300
MIN_COVERAGE = .99
# Shortwave infrared shows strong heat and burnt land through thin smoke.
PICTURES = {
    "natural": (("red", "green", "blue"), .22),
    "heat": (("swir22", "nir08", "red"), .50),
}
BANDS = tuple(dict.fromkeys(band for bands, _ in PICTURES.values() for band in bands))
SCENE_CLASSES = "scl"
CLOUDY_CLASSES = (0, 1, 3, 8, 9, 10)
CLEAR_AIR, HAZE_RANGE = .05, .10
ITEM_ID = re.compile(r"[a-zA-Z0-9_-]{1,160}")


class OpticalUnavailable(RuntimeError):
    """A remote scene or its required metadata is unavailable."""


class OpticalTimeout(OpticalUnavailable):
    """The current publication has used its remote time allowance."""


@dataclass(frozen=True)
class Grid:
    bounds: tuple
    width: int = WIDTH
    height: int = HEIGHT

    @classmethod
    def around(cls, bounds):
        """Frame a fire with a margin. Small fires get at least 5 km of their surroundings."""
        west, south, east, north = bounds
        if not (-180 < west < east < 180 and -85 < south < north < 85):
            return None
        lon, lat = (west + east) / 2, (south + north) / 2
        east_m, north_m = scale(lat)
        width = max(MIN_WIDTH_M, (east - west) * east_m + 2 * MARGIN_M,
                    ((north - south) * north_m + 2 * MARGIN_M) * WIDTH / HEIGHT)
        if width > MAX_WIDTH_M:
            return None
        dx, dy = width / 2 / east_m, width * HEIGHT / WIDTH / 2 / north_m
        return cls(tuple(round(value, 6) for value in (lon - dx, lat - dy, lon + dx, lat + dy)))

    def holds(self, bounds):
        """Keep a frame while the fire and its margin still fit, so older pictures stay comparable."""
        east_m, north_m = scale((bounds[1] + bounds[3]) / 2)
        dx, dy = MARGIN_M * .9 / east_m, MARGIN_M * .9 / north_m
        west, south, east, north = self.bounds
        return west <= bounds[0] - dx and south <= bounds[1] - dy and east >= bounds[2] + dx and north >= bounds[3] + dy


def scale(lat):
    return 111_320 * math.cos(math.radians(lat)), 111_320


def scene_record(item):
    baseline = item["properties"]["s2:processing_baseline"]
    if item["collection"] != SENTINEL or not isinstance(baseline, str) or not 0 < len(baseline) <= 100:
        raise ValueError("Unsupported scene")
    observed = datetime.fromisoformat(item["properties"]["datetime"])
    if observed.tzinfo is None or not ITEM_ID.fullmatch(item["id"]):
        raise ValueError("Invalid scene metadata")
    return {"collection": SENTINEL, "item_id": item["id"], "acquired_at": utc_text(observed),
            "processing_baseline": baseline}


class OpticalSource:
    def __init__(self, deadline):
        self.deadline = deadline

    def timeout(self):
        remaining = self.deadline - time.monotonic()
        if remaining < 1:
            raise OpticalTimeout
        return max(1, min(8, int(remaining)))

    def scenes(self, grid, window):
        """List scenes that cover the frame, oldest first."""
        query = urlencode({"collections": SENTINEL, "bbox": ",".join(map(str, grid.bounds)),
                           "datetime": "/".join(map(utc_text, window)), "limit": 60})
        try:
            with urlopen(f"{STAC}/search?{query}", timeout=self.timeout()) as response:
                data = response.read(4_000_001)
            if len(data) > 4_000_000:
                raise OpticalUnavailable
            items = json.loads(data).get("features", [])
        except (OSError, ValueError) as error:
            raise OpticalUnavailable from error
        frame, scenes = box(*grid.bounds), []
        for item in items:
            try:
                record = scene_record(item)
                if (window[0] <= datetime.fromisoformat(record["acquired_at"]) <= window[1]
                        and shape(item["geometry"]).intersection(frame).area >= MIN_COVERAGE * frame.area):
                    scenes.append((record, item))
            except (AttributeError, GEOSException, KeyError, TypeError, ValueError):
                continue
        return sorted(scenes, key=lambda scene: (scene[0]["acquired_at"], scene[0]["item_id"]))

    def window(self, item, band, grid):
        asset = item["assets"][band]
        url = urlsplit(asset["href"])
        if (url.scheme != "https" or url.netloc != HOST or url.query or url.fragment
                or not url.path.startswith(f"/{SENTINEL}/") or not url.path.lower().endswith(".tif")):
            raise OpticalUnavailable
        timeout = str(self.timeout())
        try:
            # GDAL reads only the byte ranges that this window needs.
            with gdal.config_options({
                "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "GDAL_HTTP_MAX_RETRY": "0", "GDAL_PAM_ENABLED": "NO",
                "GDAL_HTTP_TIMEOUT": timeout, "GDAL_HTTP_CONNECTTIMEOUT": timeout,
            }), gdal.quiet_errors():
                raster = gdal.OpenEx("/vsicurl/" + url.geturl(), gdal.OF_RASTER, allowed_drivers=["GTiff"])
                data = aligned_window(raster, grid, "near" if band == SCENE_CLASSES else "bilinear")
        except RuntimeError as error:
            raise OpticalUnavailable from error
        if band == SCENE_CLASSES:
            return np.nan_to_num(data, nan=0).astype(np.uint8)
        values = asset["raster:bands"][0]
        factor, offset = float(values["scale"]), float(values["offset"])
        if not (0 < factor < .01 and -1 < offset <= 0):
            raise OpticalUnavailable
        return data * factor + offset

    def quality(self, item, grid):
        """Score a scene from 0 to 1 by its clear share, and lower the score for haze.

        Haze lifts the darkest blue pixels. The scene classes often miss it.
        """
        clear = 1 - float(np.isin(self.window(item, SCENE_CLASSES, grid), CLOUDY_CLASSES).mean())
        dark = float(np.nanpercentile(self.window(item, "blue", grid), 10))
        return round(clear * min(1, max(0, 1 - (dark - CLEAR_AIR) / HAZE_RANGE)), 4)

    def pictures(self, item, grid):
        with ThreadPoolExecutor(max_workers=len(BANDS)) as pool:
            bands = dict(zip(BANDS, pool.map(lambda band: self.window(item, band, grid), BANDS)))
        return {name: webp([bands[band] for band in chosen], brightest)
                for name, (chosen, brightest) in PICTURES.items()}


def aligned_window(raster, grid, resampling):
    if raster is None or raster.RasterCount != 1:
        raise OpticalUnavailable
    crop = gdal.Warp("", raster, format="MEM", outputBounds=grid.bounds, dstSRS="EPSG:4326",
                     width=grid.width, height=grid.height, resampleAlg=resampling,
                     outputType=gdal.GDT_Float32, dstNodata=float("nan"))
    if crop is None:
        raise OpticalUnavailable
    return crop.ReadAsArray()


def webp(bands, brightest):
    """Use one fixed stretch, so two dates can be compared."""
    values = np.sqrt(np.clip(np.nan_to_num(np.dstack(bands), nan=0) / brightest, 0, 1))
    out = io.BytesIO()
    Image.fromarray(np.rint(values * 255).astype(np.uint8)).save(out, format="WEBP", quality=75, method=4)
    return out.getvalue()
