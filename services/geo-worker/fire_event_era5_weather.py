"""Store CDS ERA5-Land weather for fire event revisions with available archive data."""

import argparse
import logging
import math
import os
import time
from collections import defaultdict
from datetime import UTC, date, datetime
from itertools import groupby, islice

import psycopg
from psycopg.types.json import Jsonb

from era5_land import (
    DATASET, DATASET_URL, RAIN, STEP, SURFACE, VARIABLES,
    open_client, sample_batches,
)
from fire_event_weather import DAY, HOUR, RETENTION_DAYS, connect, in_india_crop, interpolate_surface, midnight, summarize_passes
from gfs_weather import floor_hour
from publication_event_inputs import add_event_scope_argument, current_page_event, event_season_start
from publication_rights import CC_BY

LOGGER = logging.getLogger(__name__)
DATA_START = midnight(date(1950, 1, 1))
LATENCY_DAYS = 5
WATCH_SECONDS = 6 * 3600
METHOD = "era5-land-event-weather-v1"
MAX_BATCH_PASSES = 16_384
PASS_FETCH_SIZE = 1024


def available_until(now):
    # Use full UTC days about five days behind and leave room for the next
    # hourly grid. CDS can still be behind this bound, in which case we retry.
    return midnight(now.date() - (LATENCY_DAYS - 1) * DAY) - HOUR


def hours_for_pass(when):
    lower = floor_hour(when)
    return (lower,) if lower == when else (lower, lower + HOUR)


def rain_periods(end, hours):
    start = end - hours * HOUR
    if start < DATA_START:
        return
    while start < end:
        boundary = min(midnight(start.date() + DAY), end)
        # 00 UTC is the final accumulation from the previous day. A
        # segment starting at 00 UTC therefore has a zero baseline.
        yield boundary, start if start.hour else None
        start = boundary


def sampling_points(events):
    surface, rain = defaultdict(set), defaultdict(set)
    for passes in events.values():
        for row in passes:
            point = row["lon"], row["lat"]
            if in_india_crop(*point):
                for valid in hours_for_pass(row["observed_at"]):
                    surface[valid].add(point)
        latest = passes[-1]
        point = latest["lon"], latest["lat"]
        if in_india_crop(*point):
            end = floor_hour(latest["observed_at"])
            for hours in (24, 72):
                for boundary, base in rain_periods(end, hours):
                    rain[boundary].add(point)
                    if base is not None:
                        rain[base].add(point)
    return surface, rain


def hourly_surface(values, at, point):
    u, v, temperature, dewpoint = (values[at, param][point] for param in SURFACE)
    if any(value is None for value in (u, v, temperature, dewpoint)):
        return None
    temperature -= 273.15
    dewpoint -= 273.15
    # Ratio of saturation vapour pressures over water (Magnus formula).
    humidity = 100 * math.exp(17.625 * (dewpoint / (243.04 + dewpoint) - temperature / (243.04 + temperature)))
    return {"u": u, "v": v, "temperature": temperature, "rh": min(100, humidity)}


def rain_window(values, periods, point):
    totals = []
    for end, base in periods:
        total = values[end, RAIN][point]
        before = 0 if base is None else values[base, RAIN][point]
        if total is None or before is None:
            return None
        totals.append(max(0, total - before))
    return round(math.fsum(totals) * 1000, 2)


def event_weather(passes, values, versions):
    fields, pass_sources, rain_sources, samples = {}, {}, {}, []

    def source(at, param):
        return fields.setdefault((at, param), len(fields))

    for row in passes:
        point = row["lon"], row["lat"]
        if not in_india_crop(*point):
            continue
        hours = hours_for_pass(row["observed_at"])
        readings = [hourly_surface(values, at, point) for at in hours]
        if any(reading is None for reading in readings):
            continue
        pass_sources[row["pass_key"]] = [source(at, param) for at in hours for param in SURFACE]
        if len(readings) == 2:
            weight = (row["observed_at"] - hours[0]) / HOUR
            samples.append(interpolate_surface(*readings, weight))
        else:
            samples.append(readings[0])

    summary = summarize_passes(len(passes), samples)
    latest = passes[-1]
    point = latest["lon"], latest["lat"]
    if in_india_crop(*point):
        end = floor_hour(latest["observed_at"])
        summary["rain_end_at"] = end.isoformat()
        for hours in (24, 72):
            periods = list(rain_periods(end, hours))
            if periods and (amount := rain_window(values, periods, point)) is not None:
                summary[f"rain_{hours}h_mm"] = amount
                rain_sources[str(hours)] = [
                    {"end_source": source(at, RAIN), "subtract_source": source(base, RAIN) if base else None}
                    for at, base in periods
                ]
    return summary, {
        "product": DATASET, "source_url": DATASET_URL, "license_url": CC_BY,
        "sampling_version": METHOD, "grid_degrees": STEP,
        "sources": [{"valid_at": at.isoformat(), "variable": VARIABLES[param], "expver": versions[at, param]}
                    for at, param in fields],
        "passes": pass_sources, "rain": rain_sources,
    }


def pending_events(cursor, start, end, season_start):
    """Stream all passes of unsampled revisions whose latest pass is in the window."""
    scope_filter = f"AND {current_page_event('m.event_id')}" if season_start is not None else ""
    scope_params = (season_start,) if season_start is not None else ()
    cursor.execute(f"""
        WITH candidates AS (
            SELECT DISTINCT m.event_id, m.revision FROM fire_event_pass_metrics m
            WHERE m.observed_at >= %s AND m.observed_at < %s {scope_filter}
        )
        SELECT m.event_id, m.revision, m.pass_key, m.observed_at,
               (ST_XMin(footprint) + ST_XMax(footprint)) / 2 AS lon,
               (ST_YMin(footprint) + ST_YMax(footprint)) / 2 AS lat
        FROM candidates c JOIN fire_event_pass_metrics m USING (event_id, revision)
        WHERE NOT EXISTS (
            SELECT 1 FROM fire_event_era5_weather w WHERE (w.event_id, w.revision) = (c.event_id, c.revision)
        ) AND NOT EXISTS (
            SELECT 1 FROM fire_event_pass_metrics later
            WHERE (later.event_id, later.revision) = (c.event_id, c.revision) AND later.observed_at >= %s
        )
        ORDER BY m.event_id, m.revision, m.observed_at, m.pass_key
    """, (start, end, *scope_params, end))


def sampling_batches(rows, max_passes):
    events = {}
    size = 0
    for key, passes in groupby(rows, lambda row: (row["event_id"], row["revision"])):
        revision = list(islice(passes, max_passes + 1))
        if events and size + len(revision) > max_passes:
            yield events
            events = {}
            size = 0
        if len(revision) > max_passes:
            raise ValueError(f"ERA5-Land revision {key[0]}/{key[1]} exceeds the {max_passes:,} pass batch limit")
        events[key] = revision
        size += len(revision)
    if events:
        yield events


def store_batch(db, client, events):
    values, versions = sample_batches(client, *sampling_points(events))
    # Commit the sampling batch together. A missing CDS field leaves the batch
    # pending, while a sampled land-mask miss is a completed attempt.
    rows = (event_weather(passes, values, versions) for passes in events.values())
    with db.transaction(), db.cursor() as cursor:
        cursor.executemany("""
            INSERT INTO fire_event_era5_weather (event_id, revision, summary, provenance)
            VALUES (%s, %s, %s, %s) ON CONFLICT (event_id, revision) DO NOTHING
        """, ((*key, Jsonb(summary), Jsonb(provenance)) for key, (summary, provenance) in zip(events, rows)))


def refresh_window(db, client, start, end, *, season_start=None):
    written = 0
    with db.cursor(name="era5_pending_passes", withhold=True) as passes:
        passes.itersize = PASS_FETCH_SIZE
        # The held cursor materializes on the server at commit. No snapshot
        # or read locks stay open while waiting on CDS or writing batches.
        with db.transaction():
            pending_events(passes, start, end, season_start)
        for events in sampling_batches(passes, MAX_BATCH_PASSES):
            store_batch(db, client, events)
            written += len(events)
    return written


def backfill(db, client, start, end, *, season_start=None):
    while start < end:
        next_month = midnight(start.date().replace(day=28) + 4 * DAY).replace(day=1)
        stop = min(next_month, end)
        count = refresh_window(db, client, start, stop, season_start=season_start)
        if count:
            LOGGER.info("Stored ERA5-Land weather for %s revisions with latest pass in [%s, %s) UTC", count, start, stop)
        start = stop


def run(start=None, end=None, *, event_scope="all"):
    now = datetime.now(UTC)
    cutoff = available_until(now)
    if start is None:
        start = midnight(cutoff.date() - (RETENTION_DAYS - 1) * DAY)
    end = min(end or cutoff, cutoff)
    if start >= end:
        return
    with connect() as db:
        if not db.execute("SELECT pg_try_advisory_lock(hashtextextended('fire-event-era5-land', 0)) AS locked").fetchone()["locked"]:
            raise RuntimeError("Another ERA5-Land worker is running. Stop the watcher before a backfill")
        backfill(db, open_client(os.getenv("FIMRA_CDS_API_KEY_FILE")), start, end,
                 season_start=event_season_start(now, event_scope))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("watch")
    replay = commands.add_parser("backfill", help="sample revisions by latest pass in the UTC date range")
    replay.add_argument("--from", dest="start", type=date.fromisoformat, required=True)
    replay.add_argument("--to", dest="end", type=date.fromisoformat, required=True, help="exclusive UTC date")
    add_event_scope_argument(replay)
    args = parser.parse_args()
    if args.mode == "backfill" and not DATA_START.date() <= args.start < args.end:
        parser.error("Use an increasing UTC date range within the ERA5-Land record")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    while True:
        try:
            if args.mode == "backfill":
                run(midnight(args.start), midnight(args.end), event_scope=args.event_scope)
                return
            run()
        except psycopg.Error as error:
            message = f"Weather database error ({error.sqlstate or type(error).__name__})"
        except (OSError, RuntimeError, ValueError) as error:
            message = str(error)
        else:
            time.sleep(WATCH_SECONDS)
            continue
        if args.mode == "backfill":
            parser.exit(1, message + "\n")
        LOGGER.warning("%s", message)
        time.sleep(WATCH_SECONDS)


if __name__ == "__main__":
    main()
