"""Snapshot URLs for public fire dossiers. The publisher makes no imagery requests."""

import math
from datetime import UTC, date, datetime, timedelta
from urllib.parse import urlencode

from publication_rights import GIBS_SOURCE

IMAGERY_POLICY_VERSION = 1
SNAPSHOT_URL = "https://wvs.earthdata.nasa.gov/api/v1/snapshot"
SNAPSHOT_SIDE = 480

# NASA Worldview Snapshots base layer coverage.
# https://forum.earthdata.nasa.gov/viewtopic.php?t=5228
AQUA_START = date(2002, 7, 3)
SUOMI_START, SUOMI_END = date(2015, 11, 24), date(2026, 11, 2)
NOAA20_START = date(2018, 1, 5)


def viirs_for_day(day):
    if day >= NOAA20_START:
        return "VIIRS_NOAA20"
    if SUOMI_START <= day <= SUOMI_END:
        return "VIIRS_SNPP"
    return None


def snapshot_frame(bounds):
    """Convert public WGS84 lon/lat bounds to the snapshot API's lat/lon order."""
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90 and east - west <= 180):
        return None

    lon_pad = max(.02, (east - west) * .15)
    lat_pad = max(.02, (north - south) * .15)
    # Round outward to 0.001 degrees and keep the entire footprint in view.
    south = max(-90, math.floor((south - lat_pad) * 1000) / 1000)
    west = max(-180, math.floor((west - lon_pad) * 1000) / 1000)
    north = min(90, math.ceil((north + lat_pad) * 1000) / 1000)
    east = min(180, math.ceil((east + lon_pad) * 1000) / 1000)
    bbox = f"{south:.3f},{west:.3f},{north:.3f},{east:.3f}"
    # Match the ground aspect ratio at the centre latitude.
    x = (east - west) * math.cos(math.radians((north + south) / 2))
    y = north - south
    scale = SNAPSHOT_SIDE / max(x, y)
    return bbox, max(1, round(x * scale)), max(1, round(y * scale))


def snapshot_day(day, viirs, frame):
    bbox, width, height = frame
    layers = []
    if viirs:
        layers.extend(f"{viirs}_CorrectedReflectance_{variant}" for variant in ("TrueColor", "BandsM11-I2-I1"))
    if day >= AQUA_START:
        layers.insert(1, "MODIS_Aqua_CorrectedReflectance_TrueColor")
    if not layers:
        return None
    params = {"REQUEST": "GetSnapshot", "TIME": day.isoformat(), "BBOX": bbox, "CRS": "EPSG:4326",
              "FORMAT": "image/png", "WIDTH": width, "HEIGHT": height}
    return {"date": day.isoformat(), "snapshots": [
        {"layer": layer, "url": SNAPSHOT_URL + "?" + urlencode(dict(params, LAYERS=layer))}
        for layer in layers
    ]}


def imagery_snapshots(bounds, first_seen, last_seen):
    frame = snapshot_frame(bounds)
    first = datetime.fromisoformat(first_seen).astimezone(UTC).date()
    last = datetime.fromisoformat(last_seen).astimezone(UTC).date()
    if frame is None or first > last:
        return None

    before = first - timedelta(days=1)
    after = last + timedelta(days=1)
    # Prefer the same platform on both dates for comparison, including
    # events that span the start of NOAA-20 coverage.
    use_suomi_pair = SUOMI_START <= before < NOAA20_START and after <= SUOMI_END
    dates = {}
    for period, day in (("before", before), ("after", after)):
        platform = "VIIRS_SNPP" if use_suomi_pair else viirs_for_day(day)
        if (snapshot := snapshot_day(day, platform, frame)) is not None:
            dates[period] = snapshot
    return {"credit": GIBS_SOURCE["credit"], **dates} if dates else None
