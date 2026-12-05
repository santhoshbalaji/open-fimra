"""Retrieve bounded CDS ERA5-Land GRIB batches and retain point samples only."""

import logging
import tempfile
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from urllib.request import urlopen

import cdsapi
import eccodes
import numpy as np

from gfs_weather import EAST, NORTH, SOUTH, WEST, sample

DATASET = "reanalysis-era5-land"
DATASET_URL = f"https://cds.climate.copernicus.eu/datasets/{DATASET}"
CDS_URL = "https://cds.climate.copernicus.eu/api"
STEP = .1
WIDTH = round((EAST - WEST) / STEP) + 1
HEIGHT = round((NORTH - SOUTH) / STEP) + 1
# MARS parameter IDs, distinct even where the GRIB short names are ambiguous.
U, V, TEMPERATURE, DEWPOINT, RAIN = 165, 166, 167, 168, 228
VARIABLES = {
    U: "10m_u_component_of_wind",
    V: "10m_v_component_of_wind",
    TEMPERATURE: "2m_temperature",
    DEWPOINT: "2m_dewpoint_temperature",
    RAIN: "total_precipitation",
}
SURFACE = (U, V, TEMPERATURE, DEWPOINT)
MAX_FIELDS = 1000
MAX_BYTES = 512 * 1024**2
CHUNK_BYTES = 1024**2
LOGGER = logging.getLogger(__name__)


def discard_message(*args, **kwargs):
    # The CDS client can send credential-bearing diagnostics to its callbacks.
    pass


def open_client(path):
    if not path:
        raise ValueError("Set FIMRA_CDS_API_KEY_FILE to a file containing a CDS personal access token")
    try:
        key = Path(path).read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        raise ValueError("Cannot read the CDS token file") from None
    if not key or ":" in key or any(char.isspace() for char in key):
        raise ValueError("The CDS token file must contain a personal access token")
    try:
        return cdsapi.Client(url=CDS_URL, key=key, quiet=True, progress=False, retry_max=4,
                             info_callback=discard_message, warning_callback=discard_message,
                             error_callback=discard_message, debug_callback=discard_message)
    except Exception:
        raise RuntimeError("Cannot initialize the CDS client") from None


def requests_for(hours, params):
    """Pack exact hours into CDS rectangles of days × hours within each month."""
    by_month = defaultdict(lambda: defaultdict(list))
    for valid in sorted(hours):
        by_month[valid.year, valid.month][valid.hour].append(valid.day)
    for (year, month), hour_days in by_month.items():
        by_days = defaultdict(list)
        for hour, days in sorted(hour_days.items()):
            by_days[tuple(days)].append(hour)
        for days, times in by_days.items():
            per_batch = MAX_FIELDS // (len(params) * len(times))
            for i in range(0, len(days), per_batch):
                selected = days[i:i + per_batch]
                yield {
                    "variable": [VARIABLES[param] for param in params],
                    "year": [str(year)],
                    "month": [f"{month:02}"],
                    "day": [f"{day:02}" for day in selected],
                    "time": [f"{hour:02}:00" for hour in times],
                    "area": [NORTH, WEST, SOUTH, EAST],
                    "data_format": "grib",
                    "download_format": "unarchived",
                }, {datetime(year, month, day, hour, tzinfo=UTC) for day in selected for hour in times}


def download(client, request, file):
    # Stream the signed result URL ourselves to enforce the disk cap even if
    # the server sends more bytes than advertised.
    try:
        result = client.retrieve(DATASET, request)
        if result.content_length > MAX_BYTES:
            raise ValueError("ERA5-Land download exceeds 512 MiB")
        with urlopen(result.location, timeout=120) as response:
            size = 0
            while chunk := response.read(CHUNK_BYTES):
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError("ERA5-Land download exceeds 512 MiB")
                file.write(chunk)
            if size != result.content_length:
                raise ValueError("Incomplete ERA5-Land download")
    except Exception:
        # CDS and HTTP errors may include request details or signed URLs.
        raise RuntimeError("CDS request or download failed (check dataset access, availability and the 512 MiB cap)") from None
    return size


def read_grid(message):
    shape = (eccodes.codes_get_long(message, "Nj"), eccodes.codes_get_long(message, "Ni"))
    bounds = tuple(eccodes.codes_get_double(message, key) for key in (
        "longitudeOfFirstGridPointInDegrees", "latitudeOfLastGridPointInDegrees",
        "longitudeOfLastGridPointInDegrees", "latitudeOfFirstGridPointInDegrees",
        "iDirectionIncrementInDegrees", "jDirectionIncrementInDegrees",
    ))
    if (shape != (HEIGHT, WIDTH) or not np.allclose(bounds, (WEST, SOUTH, EAST, NORTH, STEP, STEP))
            or eccodes.codes_get_long(message, "scanningMode") != 0):
        raise ValueError("Unexpected ERA5-Land grid")
    grid = eccodes.codes_get_values(message).reshape(shape)
    if eccodes.codes_get_long(message, "bitmapPresent"):
        grid[grid == eccodes.codes_get_double(message, "missingValue")] = np.nan
    return grid


def sample_file(file, slots, pending, values, versions):
    while (message := eccodes.codes_grib_new_from_file(file)) is not None:
        try:
            param = eccodes.codes_get_long(message, "paramId")
            day = eccodes.codes_get_long(message, "validityDate")
            clock = eccodes.codes_get_long(message, "validityTime")
            at = datetime.strptime(f"{day:08}{clock:04}", "%Y%m%d%H%M").replace(tzinfo=UTC)
            if (at, param) not in pending:
                raise ValueError("Unexpected or duplicate field in ERA5-Land GRIB")
            version = eccodes.codes_get_string(message, "experimentVersionNumber")
            if version not in {"0001", "0005"}:
                raise ValueError("Unexpected ERA5-Land GRIB release")
            grid = read_grid(message)
            values[at, param] = {point: sample(grid, *point, step=STEP) for point in slots[at]}
            versions[at, param] = version
            pending.remove((at, param))
        finally:
            eccodes.codes_release(message)
    if pending:
        raise ValueError("ERA5-Land GRIB is missing a requested field")


def sample_batches(client, surface, rain):
    values, versions = {}, {}
    for slots, params in ((surface, SURFACE), (rain, (RAIN,))):
        for request, times in requests_for(slots, params):
            # An unnamed file also releases the space if the process dies.
            with tempfile.TemporaryFile() as file:
                size = download(client, request, file)
                file.seek(0)
                pending = {(at, param) for at in times for param in params}
                sample_file(file, slots, pending, values, versions)
            LOGGER.info("Sampled %s ERA5-Land fields from %s bytes", len(times) * len(params), size)
    return values, versions
