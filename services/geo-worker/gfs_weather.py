"""Range-read NOAA GFS GRIB2 and sample the India crop."""

import hashlib
import json
import math
import os
import re
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from functools import lru_cache
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import numpy as np
from osgeo import gdal

from publication_rights import GFS_SOURCE

PRODUCT = "gfs.pgrb2.0p25"
SOURCE_URL_PATTERN = (
    "https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.{cycle:%Y%m%d}/{cycle:%H}/atmos/"
    "gfs.t{cycle:%H}z.pgrb2.0p25.f{lead:03d}"
)
CREDIT = GFS_SOURCE["credit"]
WEST, SOUTH, EAST, NORTH = 67, 6, 98, 38
STEP = .25
SHAPE = (round((NORTH - SOUTH) / STEP) + 1, round((EAST - WEST) / STEP) + 1)
HOUR = timedelta(hours=1)
CYCLE = 6 * HOUR
MAX_LEAD = 24
CACHE_LIMIT = 512 * 1024**2
MAX_INDEX = 256 * 1024
MAX_MESSAGE = 16 * 1024**2
SURFACE = {
    ("UGRD", "10 m above ground"): "u",
    ("VGRD", "10 m above ground"): "v",
    ("TMP", "2 m above ground"): "temperature",
    ("RH", "2 m above ground"): "rh",
    ("GUST", "surface"): "gust",
}
REQUIRED = {"u", "v", "temperature", "rh"}
FIELDS = {
    **{field: grib for (grib, _), field in SURFACE.items()},
    "rain": "APCP",
}
ACCUMULATION = re.compile(r"(\d+)-(\d+) hour acc fcst")


@dataclass(frozen=True)
class Message:
    field: str
    offset: int
    next_offset: int
    start_hour: int | None = None


@dataclass(frozen=True)
class Asset:
    cycle: datetime
    lead: int
    available_at: datetime
    url: str
    etag: str
    size: int
    messages: tuple[Message, ...]

    @property
    def valid_at(self):
        return self.cycle + self.lead * HOUR

    def provenance(self):
        return {
            "cycle_at": self.cycle.isoformat(),
            "valid_at": self.valid_at.isoformat(),
            "lead_hours": self.lead,
            "kind": "forecast" if self.lead else "analysis",
            "available_at": self.available_at.isoformat(),
            "etag": self.etag,
        }


def floor_hour(when):
    return when.astimezone(UTC).replace(minute=0, second=0, microsecond=0)


def floor_cycle(when):
    hour = floor_hour(when)
    return hour.replace(hour=hour.hour // 6 * 6)


def candidate_cycles(valid, as_of, earliest):
    cycle = floor_cycle(min(valid, as_of))
    while cycle >= earliest and valid - cycle <= MAX_LEAD * HOUR:
        yield cycle, (valid - cycle) // HOUR
        cycle -= CYCLE


def parse_index(body, cycle, lead, size):
    rows = [row.split(":", 6) for row in body.decode("ascii").splitlines() if row]
    offsets = [int(row[1]) for row in rows] + [size]
    if not rows or offsets[0] != 0 or any(a > b for a, b in zip(offsets, offsets[1:])) or offsets[-2] >= size:
        raise ValueError("Invalid GFS sidecar offsets")

    # Multiple submessages can share one GRIB message offset. The range ends
    # at the next distinct offset in the complete index.
    distinct = sorted(set(offsets))
    ends = dict(zip(distinct, distinct[1:]))
    messages = {}
    for _, offset, init, parameter, level, period, _ in rows:
        if init != cycle.strftime("d=%Y%m%d%H"):
            raise ValueError("GFS sidecar cycle does not match object")
        start = None
        field = SURFACE.get((parameter, level))
        if field and period != (f"{lead} hour fcst" if lead else "anl"):
            continue
        if (parameter, level) == ("APCP", "surface"):
            match = ACCUMULATION.fullmatch(period)
            if match:
                start, end = map(int, match.groups())
                if 0 <= start < end == lead:
                    field = "rain"
        if field:
            # GFS lists the operational accumulation first when both periods
            # have identical bounds (f001–f006).
            messages.setdefault((field, start), Message(field, int(offset), ends[int(offset)], start))
    return tuple(messages.values())


class DiskCache:
    """Single-writer LRU for the dedicated weather directory."""

    prefix = "gfs-v1-"

    def __init__(self, directory, limit=CACHE_LIMIT):
        self.directory = directory
        self.limit = limit
        self.entries = {}
        for path in directory.glob("gfs-v*-*"):
            if path.name.startswith(self.prefix) and not path.name.endswith(".tmp"):
                info = path.stat()
                self.entries[path.name] = (info.st_mtime_ns, info.st_size)
            else:
                path.unlink()
        self.size = sum(size for _, size in self.entries.values())
        self.evict(0)

    def evict(self, incoming):
        if self.size + incoming <= self.limit:
            return
        for name in sorted(self.entries, key=self.entries.get):
            self.discard(name.removeprefix(self.prefix))
            if self.size + incoming <= self.limit:
                break

    def discard(self, key):
        name = self.prefix + key
        if name in self.entries:
            _, size = self.entries.pop(name)
            (self.directory / name).unlink(missing_ok=True)
            self.size -= size

    def read(self, key):
        name = self.prefix + key
        if name not in self.entries:
            return None
        path = self.directory / name
        os.utime(path)
        _, size = self.entries[name]
        self.entries[name] = (time.time_ns(), size)
        return path.read_bytes()

    def write(self, key, body):
        if len(body) > self.limit:
            return
        name = self.prefix + key
        if name in self.entries:
            return
        self.evict(len(body))
        path = self.directory / name
        temp = path.with_suffix(".tmp")
        temp.write_bytes(body)
        temp.replace(path)
        self.entries[name] = (time.time_ns(), len(body))
        self.size += len(body)


def decode_crop(payload, asset, message):
    """Decode one regular GFS grid and keep only the points in the India box."""
    path = "/vsimem/fimra-gfs.grib2"
    gdal.FileFromMemBuffer(path, payload)
    try:
        with gdal.config_option("GRIB_NORMALIZE_UNITS", "YES"), gdal.ExceptionMgr():
            with gdal.OpenEx(path, gdal.OF_RASTER, allowed_drivers=["GRIB"], open_options=["USE_IDX=NO"]) as ds:
                lon, dx, x_rotation, lat, y_rotation, dy = ds.GetGeoTransform()
                if not ds.GetSpatialRef().IsGeographic() or (dx, dy, x_rotation, y_rotation) != (STEP, -STEP, 0, 0):
                    raise ValueError("Unexpected GFS grid")
                x = (WEST - lon) / STEP - .5
                y = (lat - NORTH) / STEP - .5
                height, width = SHAPE
                if not (x.is_integer() and y.is_integer() and 0 <= x <= ds.RasterXSize - width
                        and 0 <= y <= ds.RasterYSize - height):
                    raise ValueError("GFS grid does not align with the India crop")
                band = ds.GetRasterBand(1)
                element = band.GetMetadataItem("GRIB_ELEMENT") or ""
                ref_time = int(band.GetMetadataItem("GRIB_REF_TIME").split()[0])
                valid_time = int(band.GetMetadataItem("GRIB_VALID_TIME").split()[0])
                if (element.rstrip("0123456789") != FIELDS[message.field]
                        or ref_time != asset.cycle.timestamp() or valid_time != asset.valid_at.timestamp()):
                    raise ValueError(f"GFS GRIB metadata does not match {message.field} and its cycle/lead")
                grid = band.ReadAsArray(int(x), int(y), width, height).astype("<f4")
                missing = band.GetNoDataValue()
                if missing is not None:
                    grid[grid == missing] = np.nan
                return grid
    finally:
        gdal.Unlink(path)


def sample(grid, lon, lat, *, step=STEP):
    """Bilinear sample in grid-point coordinates, including the outside edges."""
    x, y = (lon - WEST) / step, (NORTH - lat) / step
    height, width = grid.shape
    if not (0 <= x <= width - 1 and 0 <= y <= height - 1):
        return None
    col, row = math.floor(x), math.floor(y)
    dx, dy = x - col, y - row
    value = 0.0
    for r, wy in ((row, 1 - dy), (row + 1, dy)):
        for c, wx in ((col, 1 - dx), (col + 1, dx)):
            if wx and wy:
                value += wx * wy * float(grid[r, c])
    return value if math.isfinite(value) else None


def index_key(url):
    return hashlib.sha256(url.encode()).hexdigest() + ".idx"


class Nodd:
    def __init__(self, cache, earliest, url_pattern=SOURCE_URL_PATTERN):
        self.cache = cache
        self.earliest = earliest
        self.url_pattern = url_pattern
        self.index_bytes = 0
        self.grib_bytes = 0
        self.index = lru_cache(maxsize=512)(self._index)
        self.grid = lru_cache(maxsize=48)(self._grid)

    def _index(self, cycle, lead):
        url = self.url_pattern.format(cycle=cycle, lead=lead)
        key = index_key(url)
        cached = self.cache.read(key)
        if cached is None:
            try:
                with urlopen(url + ".idx", timeout=20) as response:
                    index_modified = parsedate_to_datetime(response.headers["Last-Modified"])
                    body = response.read(MAX_INDEX + 1)
                    self.index_bytes += len(body)
                if len(body) > MAX_INDEX:
                    raise ValueError("GFS sidecar exceeds the byte limit")
                with urlopen(Request(url, method="HEAD"), timeout=20) as response:
                    size = int(response.headers["Content-Length"])
                    etag = response.headers["ETag"]
                    available = max(index_modified, parsedate_to_datetime(response.headers["Last-Modified"]))
            except HTTPError as error:
                if error.code == 404:
                    error.close()
                    return None
                raise
            messages = parse_index(body, cycle, lead, size)
            metadata = [available.isoformat(), etag, size, [
                [m.field, m.offset, m.next_offset, m.start_hour] for m in messages
            ]]
            self.cache.write(key, json.dumps(metadata).encode())
        else:
            available_text, etag, size, records = json.loads(cached)
            available = datetime.fromisoformat(available_text)
            messages = tuple(Message(*record) for record in records)
        return Asset(cycle, lead, available, url, etag, size, messages)

    def asset(self, cycle, lead, as_of):
        asset = self.index(cycle, lead)
        if asset and asset.available_at <= as_of:
            return asset
        return None

    def _grid(self, asset, message):
        start, end = message.offset, message.next_offset - 1
        length = end + 1 - start
        if not 0 < length <= MAX_MESSAGE:
            raise ValueError("GFS message exceeds the byte limit")
        version = (asset.url, asset.etag, start, end)
        key = hashlib.sha256(repr(version).encode()).hexdigest() + ".grid"
        cached = self.cache.read(key)
        if cached is None:
            request = Request(asset.url, headers={"Range": f"bytes={start}-{end}", "If-Match": asset.etag})
            try:
                with urlopen(request, timeout=20) as response:
                    if response.status != 206 or response.headers.get("Content-Range") != f"bytes {start}-{end}/{asset.size}":
                        raise ValueError("GFS did not return the requested byte range")
                    payload = response.read(length + 1)
                    self.grib_bytes += len(payload)
            except HTTPError as error:
                if error.code in {404, 412}:
                    self.cache.discard(index_key(asset.url))
                    self.index.cache_clear()
                raise
            if len(payload) != length or payload[:4] != b"GRIB" or payload[-4:] != b"7777":
                raise ValueError("Incomplete GFS GRIB2 message")
            grid = decode_crop(payload, asset, message)
            self.cache.write(key, grid.tobytes())
            return grid
        return np.frombuffer(cached, dtype="<f4").reshape(SHAPE)

    def available(self, valid, as_of, *, init_by=None):
        for cycle, lead in candidate_cycles(valid, as_of if init_by is None else min(as_of, init_by), self.earliest):
            asset = self.asset(cycle, lead, as_of)
            if asset:
                yield asset

    def surface(self, valid, as_of, lon, lat):
        for asset in self.available(valid, as_of):
            messages = {message.field: message for message in asset.messages}
            if not REQUIRED <= messages.keys():
                continue
            values = {field: sample(self.grid(asset, messages[field]), lon, lat)
                      for field in SURFACE.values() if field in messages}
            if all(values[field] is not None for field in REQUIRED):
                return asset, values
        return None

    def rain(self, start, end, as_of, lon, lat):
        """Return the amount for one interval lying in a single UTC six-hour bucket."""
        for asset in self.available(end, as_of, init_by=start):
            accumulations = [m for m in asset.messages if m.field == "rain"]
            for message in sorted(accumulations, key=lambda item: -item.start_hour):
                origin = asset.cycle + message.start_hour * HOUR
                if origin > start:
                    continue
                subtract = None
                if origin < start:
                    base = self.asset(asset.cycle, (start - asset.cycle) // HOUR, as_of)
                    if base is None:
                        continue
                    subtract = next((m for m in base.messages if m.field == "rain"
                                     and m.start_hour == message.start_hour), None)
                    if subtract is None:
                        continue
                total = sample(self.grid(asset, message), lon, lat)
                previous = sample(self.grid(base, subtract), lon, lat) if subtract else 0
                # GFS packs successive fields independently. Small negative
                # differences can arise from packing precision.
                if total is not None and previous is not None and total >= previous - .1:
                    return max(0, total - previous), origin, asset, base if subtract else None
        return None
