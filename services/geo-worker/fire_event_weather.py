"""Store NOAA GFS modelled weather context for Fire Map event revisions."""

import argparse
import fcntl
import json
import logging
import math
import os
import time
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from fire_event_products import bearing_arc
from gfs_weather import (
    CREDIT, CYCLE, EAST, HOUR, NORTH, PRODUCT, SOUTH, SOURCE_URL_PATTERN, STEP, WEST,
    DiskCache, Nodd, floor_cycle, floor_hour, sample,
)
from publication_event_inputs import add_event_scope_argument, current_page_event, event_season_start

LOGGER = logging.getLogger(__name__)
DAY = timedelta(days=1)
RETENTION_DAYS = 30
LIVE_DAYS = 5
WATCH_SECONDS = 300
BATCH_SIZE = 32
CALM_M_S = .1


def midnight(day):
    return datetime.combine(day, datetime.min.time(), UTC)


def retained_since(now):
    return midnight(now.date() - (RETENTION_DAYS - 1) * DAY)


def in_india_crop(lon, lat):
    return WEST <= lon <= EAST and SOUTH <= lat <= NORTH


def interpolate_surface(values, next_values, weight):
    return {key: value + weight * (next_values[key] - value)
            for key, value in values.items() if value is not None and next_values.get(key) is not None}


def pass_sample(nodd, when, lon, lat):
    lower = floor_hour(when)
    first = nodd.surface(lower, when, lon, lat)
    if first is None:
        return None
    asset, values = first
    if lower == when:
        return [asset], values

    second = nodd.surface(lower + HOUR, when, lon, lat)
    if second is None:
        return None
    other, next_values = second
    weight = (when - lower) / HOUR
    return [asset, other], interpolate_surface(values, next_values, weight)


def wind(values):
    u, v = values["u"], values["v"]
    speed = math.hypot(u, v)
    direction = math.degrees(math.atan2(-u, -v)) % 360 if speed >= CALM_M_S else None
    return speed, direction


def rain_window(nodd, start, end, when, lon, lat, source_ref):
    totals, periods = [], []
    while start < end:
        boundary = min(floor_cycle(start) + CYCLE, end)
        result = nodd.rain(start, boundary, when, lon, lat)
        if result is not None:
            amount, origin, asset, base = result
            totals.append(amount)
            periods.append({
                "accumulation_start_hour": (origin - asset.cycle) // HOUR,
                "end_source": source_ref(asset),
                "subtract_source": source_ref(base) if base else None,
            })
        start = boundary
        if result is None:
            return None, []
    return round(math.fsum(totals), 2), periods


def summarize_passes(pass_count, samples):
    speeds, directions = [], []
    for values in samples:
        speed, direction = wind(values)
        speeds.append(speed)
        if direction is not None:
            directions.append(direction)
    compass = None
    if directions:
        start, span = bearing_arc(directions)
        compass = {"start_deg": round(start, 1) % 360, "clockwise_span_deg": round(span, 1)}

    gusts = [values["gust"] for values in samples if values.get("gust") is not None]
    return {
        "pass_count": pass_count,
        "sample_count": len(samples),
        "wind_speed_min_m_s": round(min(speeds), 2) if speeds else None,
        "wind_speed_max_m_s": round(max(speeds), 2) if speeds else None,
        "wind_from": compass,
        "gust_max_m_s": round(max(gusts), 2) if gusts else None,
        "rh_min_pct": round(min(values["rh"] for values in samples), 1) if samples else None,
        "temperature_max_c": round(max(values["temperature"] for values in samples), 1) if samples else None,
        "rain_24h_mm": None,
        "rain_72h_mm": None,
        "rain_end_at": None,
    }


def event_weather(nodd, passes):
    sources, pass_sources, samples = {}, {}, []
    for row in passes:
        lat, lon = row["lat"], row["lon"]
        if not in_india_crop(lon, lat):
            continue
        result = pass_sample(nodd, row["observed_at"], lon, lat)
        if result:
            assets, values = result
            for asset in assets:
                sources.setdefault(asset, len(sources))
            pass_sources[row["pass_key"]] = [sources[asset] for asset in assets]
            samples.append(values)

    summary = summarize_passes(len(passes), samples)
    rain_sources = {}
    latest = passes[-1]
    when, lon, lat = latest["observed_at"], latest["lon"], latest["lat"]
    if in_india_crop(lon, lat):
        rain_end = floor_hour(when)
        summary["rain_end_at"] = rain_end.isoformat()
        for hours in (24, 72):
            if rain_end - hours * HOUR < nodd.earliest:
                continue
            # Commit references only for complete rain windows.
            window_sources = sources.copy()
            amount, periods = rain_window(nodd, rain_end - hours * HOUR, rain_end, when, lon, lat,
                                          lambda asset: window_sources.setdefault(asset, len(window_sources)))
            if amount is not None:
                sources = window_sources
                summary[f"rain_{hours}h_mm"] = amount
                rain_sources[str(hours)] = periods
    return summary, {
        "product": PRODUCT,
        "source_url_pattern": SOURCE_URL_PATTERN,
        "grid_degrees": STEP,
        "credit": CREDIT,
        "sources": [asset.provenance() for asset in sources],
        "passes": pass_sources,
        "rain": rain_sources,
    }


def refresh_window(db, nodd, start, end, *, max_batches=None, season_start=None):
    """Visit revisions with a pass in the window, including superseded revisions."""
    written = 0
    scope_filter = f"AND {current_page_event('m.event_id')}" if season_start is not None else ""
    scope_params = (season_start,) if season_start is not None else ()
    limit = None if max_batches is None else max_batches * BATCH_SIZE
    # Find the window's revisions through the observed_at index once per call.
    # Walking the primary key in order and filtering on observed_at read
    # millions of rows for every batch of 32.
    keys = db.execute(f"""
        WITH window_revisions AS MATERIALIZED (
            SELECT DISTINCT m.event_id, m.revision
            FROM fire_event_pass_metrics m
            WHERE m.observed_at >= %s AND m.observed_at < %s
              {scope_filter}
        )
        SELECT k.event_id, k.revision
        FROM window_revisions k
        WHERE NOT EXISTS (
            SELECT 1 FROM fire_event_weather w WHERE (w.event_id, w.revision) = (k.event_id, k.revision)
        )
        ORDER BY k.event_id, k.revision LIMIT %s
    """, (start, end, *scope_params, limit)).fetchall()
    for key in keys:
        revision = key["event_id"], key["revision"]
        passes = db.execute("""
            SELECT pass_key, observed_at,
                   (ST_XMin(footprint) + ST_XMax(footprint)) / 2 AS lon,
                   (ST_YMin(footprint) + ST_YMax(footprint)) / 2 AS lat
            FROM fire_event_pass_metrics
            WHERE (event_id, revision) = (%s, %s)
            ORDER BY observed_at, pass_key
        """, revision).fetchall()
        summary, provenance = event_weather(nodd, passes)
        written += db.execute("""
            INSERT INTO fire_event_weather (event_id, revision, summary, provenance)
            VALUES (%s, %s, %s, %s) ON CONFLICT (event_id, revision) DO NOTHING
        """, (*revision, Jsonb(summary), Jsonb(provenance))).rowcount
    return written


@contextmanager
def open_cache(path):
    path.mkdir(parents=True, exist_ok=True)
    with (path / ".worker-lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("The GFS cache is in use by another process") from None
        yield DiskCache(path)


def connect():
    url = os.getenv("FIMRA_DATABASE_URL")
    if not url:
        raise ValueError("Set the dedicated weather worker FIMRA_DATABASE_URL")
    return psycopg.connect(url, row_factory=dict_row, autocommit=True, application_name="fimra-fire-event-weather",
                           connect_timeout=10)


def watch(cache_path):
    while True:
        try:
            with open_cache(cache_path) as cache, connect() as db:
                now = datetime.now(UTC)
                nodd = Nodd(cache, retained_since(now))
                count = refresh_window(db, nodd, midnight(now.date() - (LIVE_DAYS - 1) * DAY), now, max_batches=8)
                if count:
                    LOGGER.info("Stored GFS context for %s revisions (%s index, %s GRIB bytes)",
                                count, nodd.index_bytes, nodd.grib_bytes)
        except psycopg.Error as error:
            LOGGER.error("Weather database error (%s)", error.sqlstate or type(error).__name__)
        except (OSError, RuntimeError, ValueError) as error:
            LOGGER.error("Weather worker paused (%s)", error)
        time.sleep(WATCH_SECONDS)


def backfill(cache, start, end, now, *, season_start=None):
    nodd = Nodd(cache, retained_since(now))
    with connect() as db:
        while start < end:
            next_day = start + DAY
            count = refresh_window(db, nodd, midnight(start), min(midnight(next_day), now),
                                   season_start=season_start)
            LOGGER.info("Processed %s UTC (%s revisions, %s index and %s GRIB bytes since start)",
                        start, count, nodd.index_bytes, nodd.grib_bytes)
            start = next_day


def smoke(cache, cycle, now):
    """Download f000–f006 and one post-reset rain bucket for a single cycle."""
    nodd = Nodd(cache, retained_since(now))
    lon, lat = 78, 21
    cutoff = min(now, cycle + CYCLE - timedelta(seconds=1))
    for lead in range(8):
        asset = nodd.asset(cycle, lead, cutoff)
        if not asset:
            raise ValueError(f"GFS f{lead:03} is unavailable")
        values = {m.field: round(sample(nodd.grid(asset, m), lon, lat), 2)
                  for m in asset.messages if m.field != "rain"}
        if not {"u", "v", "temperature", "rh"} <= values.keys():
            raise ValueError("Missing required GFS surface messages")
        if lead:
            start = cycle + (lead - 1) * HOUR
            result = nodd.rain(start, start + HOUR, cutoff, lon, lat)
            if not result or result[2].cycle != cycle:
                raise ValueError("GFS precipitation missing from requested cycle")
            values["rain_mm"] = round(result[0], 2)
        LOGGER.info("GFS f%03d %s %s", lead, asset.available_at.isoformat(), json.dumps(values, sort_keys=True))
    LOGGER.info("GFS cycle %s: %d bytes (%d index, %d GRIB)", cycle.isoformat(),
                nodd.index_bytes + nodd.grib_bytes, nodd.index_bytes, nodd.grib_bytes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=Path("/gfs-cache"))
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("watch")
    replay = commands.add_parser("backfill", help="sample pass times in a recent UTC date range")
    replay.add_argument("--from", dest="start", type=date.fromisoformat, required=True)
    replay.add_argument("--to", dest="end", type=date.fromisoformat, required=True, help="exclusive UTC date")
    add_event_scope_argument(replay)
    probe = commands.add_parser("smoke", help="check one cycle and log download bytes (use an empty cache)")
    probe.add_argument("--cycle", type=datetime.fromisoformat, required=True)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    if args.mode == "watch":
        watch(args.cache)
        return
    now = datetime.now(UTC)
    earliest = retained_since(now)
    if args.mode == "backfill" and not earliest.date() <= args.start < args.end <= now.date() + DAY:
        parser.error(f"Use a UTC range within {earliest.date()} through {now.date()} with an exclusive end")
    if args.mode == "smoke" and not (
        args.cycle.utcoffset() == timedelta(0) and args.cycle == floor_cycle(args.cycle)
        and earliest <= args.cycle <= now
    ):
        parser.error("Use a recent 00, 06, 12 or 18 UTC cycle in ISO 8601 format")
    try:
        with open_cache(args.cache) as cache:
            if args.mode == "backfill":
                backfill(cache, args.start, args.end, now, season_start=event_season_start(now, args.event_scope))
            else:
                smoke(cache, args.cycle, now)
    except psycopg.Error as error:
        parser.exit(1, f"Weather database error ({error.sqlstate or type(error).__name__})\n")
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
