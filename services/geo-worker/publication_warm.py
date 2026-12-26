"""Ask for the first files of a new publication through the public address, so that the CDN holds them."""

import json
import time
from concurrent.futures import ThreadPoolExecutor, wait
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen

# The publication waits at most this long for the CDN.
LIMIT_SECONDS = 10
# The same small computer answers these requests and the readers, so ask for a few at a time.
AT_ONCE = 3
MAX_BYTES = 4 << 20
CHUNK = 1 << 16


def first_files(root, pointer):
    """Name what a reader opens first, with the files of the home page at the front."""
    areas = json.loads((root / pointer["areas"]).read_text(encoding="utf-8"))
    events = pointer.get("events", {})
    names = [
        pointer["areas"], pointer.get("fire_groups"), pointer.get("state_directory"),
        areas.get("objects", {}).get(areas["india"]),
        pointer.get("official_alerts"), pointer.get("official_alert_areas"), pointer.get("points_24h"),
        pointer.get("freshness"), pointer.get("weather_forecast"), pointer.get("hotspot_events"),
        *(events.get(key) for key in ("id_index", "directory", "listing", "home")),
        # Files for the pages behind the first view.
        pointer.get("manifest"), pointer.get("briefs"), pointer.get("h3", {}).get("3"),
        pointer.get("daily_points", {}).get(pointer.get("map_as_of", "")[:10]), pointer.get("rights"),
    ]
    return [name for name in dict.fromkeys(names)
            if name and (root / name).is_file() and (root / name).stat().st_size <= MAX_BYTES]


def site_origin(origins):
    """Take the first site from a list of allowed origins. A wildcard names no site."""
    return next((origin for origin in map(str.strip, (origins or "").split(",")) if origin and origin != "*"), None)


def _fetch(address, origin, end):
    # The CDN keeps a copy for each Origin header, so ask as a browser on the site does.
    request = Request(address, headers={"Accept-Encoding": "gzip", **({"Origin": origin} if origin else {})})
    left = end - time.monotonic()
    if left <= 0:
        return False
    with urlopen(request, timeout=left) as response:
        while time.monotonic() < end:
            if not response.read(CHUNK):
                return True
    return False


def warm(base, origin, root, pointer, limit=LIMIT_SECONDS):
    """Fill the CDN location nearest to this computer. A failure or a slow answer never stops the publication."""
    end = time.monotonic() + limit
    try:
        url = urlsplit(base)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.query or url.fragment:
            raise ValueError("Invalid warming URL")
        names = first_files(root, pointer)
        pool = ThreadPoolExecutor(max_workers=AT_ONCE)
        try:
            tasks = [pool.submit(_fetch, urljoin(base.rstrip("/") + "/", name), origin, end) for name in names]
            done, _ = wait(tasks, timeout=max(0, end - time.monotonic()))
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
        ready = sum(not task.exception() and task.result() for task in done)
        print(f"Fire Map cache warming: {ready} of {len(names)} ready", flush=True)
    except Exception as error:  # The map matters more than its copies.
        print(f"Fire Map cache warming skipped ({type(error).__name__})", flush=True)
