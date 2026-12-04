"""Cache the Copernicus DEM 2021 GLO-90 tiles from the public AWS mirror."""
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from pathlib import Path
import re
import shutil
import tempfile
import time
from urllib.request import urlopen

BUCKET = "https://copernicus-dem-90m.s3.eu-central-1.amazonaws.com"
TILE = re.compile(r"Copernicus_DSM_COG_30_([NS])(\d{2})_00_([EW])(\d{3})_00_DEM")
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


def tile_names(index, bounds):
    west, south, east, north = bounds
    for name in index.splitlines():
        match = TILE.fullmatch(name)
        if match:
            ns, lat, ew, lon = match.groups()
            y = int(lat) * (-1 if ns == "S" else 1)
            x = int(lon) * (-1 if ew == "W" else 1)
            # Include adjacent degrees for resampling and slope calculations.
            if x <= east and x + 1 >= west and y <= north and y + 1 >= south:
                yield name


def download(url, target):
    if target.is_file():
        return target
    for attempt in range(3):
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as handle:
            temporary = Path(handle.name)
            try:
                with urlopen(url, timeout=60) as response:
                    shutil.copyfileobj(response, handle)
                    if handle.tell() != int(response.headers["Content-Length"]):
                        raise OSError(f"Incomplete download: {url}")
                handle.close()
                temporary.replace(target)
                return target
            except (OSError, HTTPException):
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
            finally:
                temporary.unlink(missing_ok=True)


def tile_inventory(cache, bounds):
    cache.mkdir(parents=True, exist_ok=True)
    index = download(f"{BUCKET}/tileList.txt", cache / "tileList.txt")
    names = sorted(set(tile_names(index.read_text(), bounds)))
    if not names:
        raise ValueError("No Copernicus DEM tiles intersect the requested bounds")
    return index, names


def dem_tiles(cache, bounds):
    _, names = tile_inventory(cache, bounds)

    def get(name):
        return download(f"{BUCKET}/{name}/{name}.tif", cache / f"{name}.tif")

    print(f"Checking {len(names)} Copernicus GLO-90 tiles in {cache}", flush=True)
    with ThreadPoolExecutor(max_workers=6) as workers:
        return list(workers.map(get, names))
