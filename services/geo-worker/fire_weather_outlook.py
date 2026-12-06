"""Fetch a validated fire weather run into the publisher's private cache."""

import argparse
import fcntl
import json
import math
import os
import re
import tempfile
import time
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from http.client import HTTPException
from pathlib import Path
from typing import Protocol
from urllib.request import urlopen

import h5py
import numpy as np
from shapely import intersects_xy

from publication_files import sync, write_json
from publication_mask import natural_earth_mask
from publication_rights import MASK_VERSION
from publication_rows import utc_text

CACHE_SCHEMA = 1
CACHE_FILE = "run.json"
MAX_CACHE_BYTES = 8 * 1024**2
MAX_CELLS = 180_000
LEADS = 3
MAX_AGE = timedelta(hours=60)
POLL_SECONDS = 60 * 60
CPC_ROOT = "https://ftp.cpc.ncep.noaa.gov/CPC/li.xu/FWI/"
CPC_ID = "noaa_cpc_fwi"
GWIS_ID = "gwis_ecmwf_fwi"
SOURCE_IDS = {"cpc": CPC_ID, "gwis": GWIS_ID}


@dataclass(frozen=True)
class Run:
    model_run: datetime
    locator: str


@dataclass(frozen=True)
class Grid:
    west: float
    north: float
    step: float
    values: np.ndarray  # Days, then north-to-south rows and west-to-east columns.
    valid: tuple[datetime, ...]
    issued: datetime


class OutlookSource(Protocol):
    id: str

    def latest(self, now: datetime) -> Run | None: ...
    def read(self, run: Run, bounds: tuple, scratch: Path) -> Grid: ...


def download(url, limit, target):
    """Stream a bounded response to disk or a small catalogue buffer."""
    for attempt in range(3):
        try:
            target.seek(0)
            target.truncate()
            deadline = time.monotonic() + 180
            with urlopen(url, timeout=20) as response:
                declared = response.headers.get("Content-Length")
                if declared is not None and not 0 < int(declared) <= limit:
                    raise ValueError("Unexpected outlook response size")
                size = 0
                while chunk := response.read1(256 * 1024):
                    size += len(chunk)
                    if size > limit or time.monotonic() > deadline:
                        raise ValueError("Outlook response exceeded its transfer budget")
                    target.write(chunk)
                if not size or declared is not None and size != int(declared):
                    raise OSError("Incomplete outlook response")
            return
        except (OSError, HTTPException):
            if attempt == 2:
                raise
            time.sleep(2 ** (attempt + 1))


def cpc_catalogue(catalogue, now):
    datasets = catalogue["datasets"]
    candidates = [date.fromisoformat(key) for key in datasets]
    days = [day for day in candidates if day <= now.date()]
    if not days:
        return None
    day = max(days)
    entry = datasets[day.isoformat()]["netcdf"]
    filename = f"gefs_fwi_{day:%Y%m%d}_00z_ensmean.nc"
    if entry["cycle"] != "00Z" or entry["path"] != filename:
        raise ValueError("Unexpected CPC catalogue entry")
    return Run(datetime.combine(day, datetime.min.time(), UTC), CPC_ROOT + filename)


def text_attr(dataset, key):
    value = dataset.attrs[key]
    return value.decode("ascii") if isinstance(value, bytes) else str(value)


def axis(dataset, units, limit):
    if (dataset.ndim != 1 or not 2 <= dataset.size <= limit or
            dataset.dtype.kind not in "fiu" or "units" in dataset.attrs and text_attr(dataset, "units") != units):
        raise ValueError("Unexpected CPC grid axis")
    points = dataset[:].astype(np.float64)
    step = points[1] - points[0]
    if not np.isfinite(points).all() or abs(step) != 0.5 or not np.all(np.diff(points) == step):
        raise ValueError("CPC grid spacing must be 0.5 degrees")
    return points


def window(points, low, high):
    selected = np.flatnonzero((points >= low - .25) & (points <= high + .25))
    if not selected.size:
        raise ValueError("CPC grid window is empty")
    low_index, high_index = selected[[0, -1]]
    return slice(int(low_index), int(high_index) + 1)


def clean_values(values, *nodata):
    valid = np.isfinite(values) & (values >= 0)
    for sentinel in nodata:
        valid &= values != sentinel
    return np.where(valid, values, np.nan)


def read_cpc(path, run, bounds):
    """Read one CF window from the ensemble mean NetCDF-4 product."""
    with h5py.File(path, "r", rdcc_nbytes=12 * 1024**2) as dataset:
        if (text_attr(dataset, "cycle_date") != run.date().isoformat() or
                text_attr(dataset, "cycle_hour") != "00Z" or text_attr(dataset, "model") != "GEFS Ensemble Mean"):
            raise ValueError("CPC model run differs from the catalogue")
        issued = datetime.fromisoformat(text_attr(dataset, "creation_date"))
        stamps = dataset["time"]
        leads = dataset["lead_day"]
        units = re.fullmatch(r"days since (.+)", text_attr(stamps, "units"))
        if (not units or stamps.shape != (16,) or leads.shape != (16,) or
                text_attr(stamps, "calendar") != "proleptic_gregorian" or
                not np.array_equal(leads[:], np.arange(1, 17))):
            raise ValueError("Unexpected CPC valid dates")
        base = datetime.fromisoformat(units[1])
        base = base.replace(tzinfo=UTC) if base.tzinfo is None else base.astimezone(UTC)
        offsets = stamps[:]
        if not np.array_equal(offsets, np.arange(16)) or base != run + timedelta(days=1):
            raise ValueError("CPC dates must correspond to forecast days 1–16")

        lat = axis(dataset["latitude"], "degrees_north", 361)
        lon = axis(dataset["longitude"], "degrees_east", 721)
        west, south, east, north = bounds
        if not (max(abs(lat)) <= 90 and -180 <= lon.min() < lon.max() <= 360 and
                lon.min() - .25 <= west < east <= lon.max() + .25 and
                lat.min() - .25 <= south < north <= lat.max() + .25):
            raise ValueError("CPC grid does not cover the outlook view")
        columns, rows = window(lon, west, east), window(lat, south, north)
        band = dataset["fwi"]
        dimensions = tuple(tuple(scale.name for _, scale in dim.items()) for dim in band.dims)
        if (band.shape != (16, lat.size, lon.size) or dimensions != (("/time",), ("/latitude",), ("/longitude",)) or
                band.dtype.kind != "f" or band.dtype.itemsize > 4 or text_attr(band, "units") != "1" or
                "scale_factor" in band.attrs or "add_offset" in band.attrs or band.is_virtual or band.external):
            raise ValueError("Unexpected CPC FWI field")
        nodata = [float(np.asarray(band.attrs["_FillValue"]).item())]
        if "missing_value" in band.attrs:
            nodata.append(float(np.asarray(band.attrs["missing_value"]).item()))
        values = clean_values(band[:LEADS, rows, columns], *nodata)
    lat, lon = lat[rows], lon[columns]
    if lat[0] < lat[-1]:
        lat, values = lat[::-1], values[:, ::-1, :]
    if lon[0] > lon[-1]:
        lon, values = lon[::-1], values[:, :, ::-1]
    return Grid(float(lon[0] - .25), float(lat[0] + .25), .5, values,
                tuple(base + timedelta(days=i) for i in range(LEADS)), issued)


class CPCSource:
    id = CPC_ID

    def latest(self, now):
        with tempfile.SpooledTemporaryFile(max_size=1024**2) as target:
            download(CPC_ROOT + "catalog.json", 4 * 1024**2, target)
            target.seek(0)
            return cpc_catalogue(json.load(target), now)

    def read(self, run, bounds, scratch):
        with scratch.open("w+b") as target:
            download(run.locator, 112 * 1024**2, target)
        return read_cpc(scratch, run.model_run, bounds)


def read_gwis_tiff(path):
    """Decode a numeric EPSG:4326 WMS tile for a future GWIS source."""
    from osgeo import gdal

    with gdal.ExceptionMgr(), gdal.OpenEx(str(path), gdal.OF_RASTER, allowed_drivers=["GTiff"]) as raster:
        srs = raster.GetSpatialRef()
        transform = raster.GetGeoTransform(can_return_null=True)
        if (not srs or not srs.IsGeographic() or srs.GetAuthorityCode(None) != "4326" or not transform or
                not 1 <= raster.RasterXSize * raster.RasterYSize <= MAX_CELLS or raster.RasterCount not in (1, 2)):
            raise ValueError("Unexpected GWIS TIFF grid")
        west, step, rx, north, ry, dy = transform
        if (not all(map(math.isfinite, transform)) or rx or ry or
                not 0 < step <= .25 or not math.isclose(step, -dy) or
                not -180 <= west < west + step * raster.RasterXSize <= 180 or
                not -90 <= north + dy * raster.RasterYSize < north <= 90):
            raise ValueError("Unexpected GWIS TIFF transform")
        band = raster.GetRasterBand(1)
        if (band.DataType not in (gdal.GDT_Float32, gdal.GDT_Float64) or band.GetUnitType() not in ("", "1") or
                band.GetScale() not in (None, 1) or band.GetOffset() not in (None, 0) or
                raster.RasterCount == 2 and raster.GetRasterBand(2).GetColorInterpretation() != gdal.GCI_AlphaBand):
            raise ValueError("GWIS TIFF must contain dimensionless numeric FWI")
        values = clean_values(band.ReadAsArray(), band.GetNoDataValue())
        values[band.GetMaskBand().ReadAsArray() == 0] = np.nan
        if raster.RasterCount == 2:
            values[raster.GetRasterBand(2).ReadAsArray() == 0] = np.nan
        return west, north, step, values


def source_id(name):
    if name not in SOURCE_IDS:
        raise ValueError("FIMRA_OUTLOOK_SOURCE must be cpc or gwis")
    return SOURCE_IDS[name]


def source_for(name):
    if source_id(name) == CPC_ID:
        return CPCSource()
    raise ValueError("GWIS needs confirmed live-layer terms and model run metadata before activation")


def cache_record(grid, run, source, mask, retrieved):
    if not (grid.issued.tzinfo and run.model_run <= grid.issued <= retrieved and
            len(grid.valid) == LEADS and all(
                run.model_run < valid and (i == 0 or valid - grid.valid[i - 1] == timedelta(days=1))
                for i, valid in enumerate(grid.valid))):
        raise ValueError("Invalid outlook run, issue or valid times")
    days, height, width = grid.values.shape
    if days != LEADS or not 1 <= height * width <= MAX_CELLS:
        raise ValueError("Outlook grid exceeds its cell budget")
    x = grid.west + (np.arange(width) + .5) * grid.step
    y = grid.north - (np.arange(height) + .5) * grid.step
    # Only model cells enter the cache. Full cell footprints keep any
    # political linework out of the public tiles.
    inside = intersects_xy(mask, x[None, :], y[:, None])
    values = np.where(inside, grid.values, np.nan)
    if not np.isfinite(values).any(axis=(1, 2)).all():
        raise ValueError("Outlook has a day without data inside the country mask")
    return {
        "schema_version": CACHE_SCHEMA, "country_mask": MASK_VERSION, "source": source,
        "model_run_at": utc_text(run.model_run), "issued_at": utc_text(grid.issued),
        "retrieved_at": utc_text(retrieved), "valid_at": [utc_text(value) for value in grid.valid],
        "grid": {"west": grid.west, "north": grid.north, "step": grid.step, "width": width, "height": height},
        "values": np.where(np.isfinite(values), values, None).reshape(LEADS, -1).tolist(),
    }


def read_cache(path):
    try:
        with path.open("rb") as file:
            data = file.read(MAX_CACHE_BYTES + 1)
        if len(data) > MAX_CACHE_BYTES:
            raise ValueError("Outlook cache exceeds its byte budget")
        record = json.loads(data)
        if record["schema_version"] == CACHE_SCHEMA and record["country_mask"] == MASK_VERSION:
            return record
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def fetch_latest(source: OutlookSource, cache, mask, clock):
    """Keep a last good run across transient failures and avoid refetching it."""
    now = clock()
    run = source.latest(now)
    if run is None:
        return "missing"
    if not timedelta(0) <= now - run.model_run < MAX_AGE:
        return "stale"
    previous = read_cache(cache / CACHE_FILE)
    if (previous and previous.get("source") == source.id and
            run.model_run <= datetime.fromisoformat(previous["model_run_at"])):
        return "unchanged"
    with tempfile.TemporaryDirectory(prefix="outlook-") as scratch:
        grid = source.read(run, mask.bounds, Path(scratch) / "upstream")
    record = cache_record(grid, run, source.id, mask, clock())
    with tempfile.TemporaryDirectory(prefix=".run-", dir=cache) as stage:
        staged = Path(stage) / CACHE_FILE
        write_json(staged, record)
        if staged.stat().st_size > MAX_CACHE_BYTES:
            raise ValueError("Outlook cache exceeds its byte budget")
        sync(staged)
        os.replace(staged, cache / CACHE_FILE)
        sync(cache)
    return "stored"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("once", "watch"))
    args = parser.parse_args()
    if os.environ.get("FIMRA_FIRE_WEATHER_OUTLOOK") != "1":
        return 0
    source = source_for(os.environ.get("FIMRA_OUTLOOK_SOURCE", "cpc"))
    mask = natural_earth_mask(Path(os.environ["FIMRA_PUBLISH_MASK"]))
    cache = Path(os.environ["FIMRA_OUTLOOK_CACHE"])
    cache.mkdir(parents=True, exist_ok=True)
    with (cache / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        failures = 0
        while True:
            try:
                result = fetch_latest(source, cache, mask, lambda: datetime.now(UTC))
                print(f"Fire weather outlook: {result}", flush=True)
                failures = 0
            except (OSError, HTTPException, KeyError, IndexError, TypeError, ValueError, RuntimeError) as error:
                print(f"Fire weather outlook fetch failed: {type(error).__name__}", flush=True)
                if args.mode == "once":
                    return 1
                failures += 1
            if args.mode == "once":
                return 0
            time.sleep(min(POLL_SECONDS, 60 * 2 ** min(6, failures - 1)) if failures else POLL_SECONDS)


if __name__ == "__main__":
    raise SystemExit(main())
