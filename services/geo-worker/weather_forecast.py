"""Make a three-day weather forecast for India from NOAA GFS, one small file for each 4° square."""

import json
import math
import tempfile
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import shapely

from gfs_weather import HOUR, NORTH, SHAPE, STEP, WEST, DiskCache, Nodd, floor_cycle
from publication_rights import GFS_SOURCE
from publication_rows import utc_text

SCHEMA = 1
CACHE_FILE = "weather-forecast.json"
PREFIX = "forecast/"
INDEX = PREFIX + "index.json"
DAYS = 3
TILE_DEGREES = 4
MAX_AGE = timedelta(hours=36)
# 08:30, 11:30, 14:30 and 17:30 in India. Fires respond most to the weather of the day.
DAYTIME = (3, 6, 9, 12)
FIELDS = ("temperature_max_c", "rh_min_pct", "wind_max_km_h", "wind_from_deg", "gust_max_km_h", "rain_mm")
CREDIT = GFS_SOURCE["credit"]


def plan(cycle):
    """List each day with its daytime leads and the ends of its six-hour rain periods."""
    first = cycle.date() + timedelta(days=cycle.hour >= 12)
    days = []
    for offset in range(DAYS):
        day = first + timedelta(days=offset)
        start = (datetime.combine(day, datetime.min.time(), cycle.tzinfo) - cycle) // HOUR
        days.append((day, [start + hour for hour in DAYTIME], [start + hour for hour in (0, 6, 12, 18) if start + hour >= 6]))
    return days


def newest_cycle(nodd, now):
    """Find the newest midnight or noon run with every lead online."""
    cycle = floor_cycle(now)
    while now - cycle <= MAX_AGE:
        if cycle.hour % 12 == 0 and nodd.index(cycle, max(plan(cycle)[-1][2])):
            return cycle
        cycle -= 6 * HOUR
    return None


def field(nodd, cycle, lead, name, start=None):
    asset = nodd.index(cycle, lead)
    message = asset and next((item for item in asset.messages if item.field == name and item.start_hour == start), None)
    if not message:
        raise ValueError(f"GFS has no {name} at lead {lead}")
    return nodd.grid(asset, message)


def day_values(nodd, cycle, leads, rain_ends):
    stack = lambda name: np.stack([field(nodd, cycle, lead, name) for lead in leads])  # noqa: E731
    u, v = stack("u"), stack("v")
    speed = np.hypot(u, v)
    strongest = speed.argmax(axis=0)[None]
    direction = np.degrees(np.arctan2(-np.take_along_axis(u, strongest, 0)[0], -np.take_along_axis(v, strongest, 0)[0])) % 360
    rain = sum(field(nodd, cycle, end, "rain", end - 6) for end in rain_ends)
    values = (stack("temperature").max(axis=0), stack("rh").min(axis=0), speed.max(axis=0) * 3.6, direction,
              stack("gust").max(axis=0) * 3.6, rain)
    return np.stack([np.round(item, 1 if name == "rain_mm" else 0) for name, item in zip(FIELDS, values)])


def cell_name(lat, lon):
    return f"{lat:.2f},{lon:.2f}"


def tiles(days, mask):
    """Keep the cells that touch India, grouped by square."""
    height, width = SHAPE
    lons, lats = np.meshgrid(WEST + np.arange(width) * STEP, NORTH - np.arange(height) * STEP)
    shapely.prepare(mask)
    inside = shapely.intersects(mask, shapely.box(lons - STEP / 2, lats - STEP / 2, lons + STEP / 2, lats + STEP / 2))
    squares = defaultdict(dict)
    for row, col in zip(*np.nonzero(inside)):
        cell = days[:, :, row, col]
        if not np.isfinite(cell).all():
            continue
        lat, lon = float(lats[row, col]), float(lons[row, col])
        key = "-".join(str(math.floor(value / TILE_DEGREES) * TILE_DEGREES) for value in (lat, lon))
        squares[key][cell_name(lat, lon)] = [[int(value) if value == int(value) else round(float(value), 1)
                                             for value in day] for day in cell]
    return dict(squares)


def read_cache(path):
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
        return record if record["schema_version"] == SCHEMA else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def refresh(cache, mask, now, make=Nodd):
    """Return a new forecast, or None when the kept one is still the newest."""
    previous = read_cache(cache / CACHE_FILE)
    with tempfile.TemporaryDirectory(prefix="forecast-") as scratch:
        nodd = make(DiskCache(Path(scratch), limit=16 * 1024**2), now - MAX_AGE)
        cycle = newest_cycle(nodd, now)
        if cycle is None or previous and utc_text(cycle) <= previous["cycle_at"]:
            return None
        days = plan(cycle)
        values = np.stack([day_values(nodd, cycle, leads, ends) for _, leads, ends in days])
    return {"schema_version": SCHEMA, "cycle_at": utc_text(cycle), "retrieved_at": utc_text(now),
            "days": [day.isoformat() for day, _, _ in days], "tiles": tiles(values, mask)}


def current_forecast(cache, cutoff):
    """Return the kept forecast while it is fresh."""
    record = read_cache(cache / CACHE_FILE)
    return record if record and cutoff - datetime.fromisoformat(record["cycle_at"]) <= MAX_AGE else None


def write_forecast(output, record):
    paths = {}
    shared = {"schema_version": SCHEMA, "cycle_at": record["cycle_at"], "days": record["days"], "fields": FIELDS}
    for key, cells in sorted(record["tiles"].items()):
        name = f"{PREFIX}{key}.json"
        output.put(name, 30_000, {**shared, "cells": cells})
        paths[key] = output.files[name]["path"]
    output.put(INDEX, 10_000, {**shared, "source": GFS_SOURCE["id"], "credit": CREDIT, "step": STEP,
                               "tile_degrees": TILE_DEGREES, "tiles": paths})
