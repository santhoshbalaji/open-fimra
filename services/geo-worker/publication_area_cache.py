"""Incremental, geometry-free area counts from the map's representatives."""

import math
import sqlite3
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import UTC, date, datetime, timedelta
from itertools import chain
from zoneinfo import ZoneInfo

from publication_rows import as_datetime, observations

IST = ZoneInfo("Asia/Kolkata")
DAY = timedelta(days=1)
# The installation backfill starts at midnight UTC, within the first IST day.
ARCHIVE_START = datetime(2024, 2, 1, tzinfo=UTC)
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
INDIA = "india"
COMPARISON_SATELLITES = ("NOAA-20", "NOAA-21")

SCHEMA = """
CREATE TABLE IF NOT EXISTS inputs (
    utc_day TEXT PRIMARY KEY, revision TEXT NOT NULL, recent INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS daily (
    utc_day TEXT NOT NULL, local_day TEXT NOT NULL, area TEXT NOT NULL,
    family TEXT NOT NULL, comparable INTEGER NOT NULL, all_land INTEGER NOT NULL,
    eligible INTEGER NOT NULL, frp_count INTEGER NOT NULL, frp_min REAL, frp_max REAL,
    PRIMARY KEY (utc_day, local_day, area, family, comparable)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS daily_area ON daily (area, local_day);
CREATE TABLE IF NOT EXISTS recent (
    utc_day TEXT NOT NULL, stamp INTEGER NOT NULL, local_day TEXT NOT NULL, area TEXT NOT NULL,
    family TEXT NOT NULL, comparable INTEGER NOT NULL, eligible INTEGER NOT NULL, frp REAL
);
CREATE INDEX IF NOT EXISTS recent_day ON recent (utc_day);
CREATE INDEX IF NOT EXISTS recent_stamp ON recent (stamp);
CREATE TABLE IF NOT EXISTS dirty (
    area TEXT NOT NULL, local_day TEXT NOT NULL, PRIMARY KEY (area, local_day)
) WITHOUT ROWID;
"""

RECENT_METRICS = """
SELECT local_day, area, family, comparable, count(*) AS all_land, sum(eligible) AS eligible,
       count(frp) AS frp_count, min(frp) AS frp_min, max(frp) AS frp_max
FROM recent WHERE stamp > ? AND stamp <= ? GROUP BY local_day, area, family, comparable
"""


def epoch_us(value):
    delta = value - EPOCH
    return delta // timedelta(microseconds=1)


def sensor(product):
    for prefix, family in (("VIIRS_", "viirs"), ("MODIS", "modis"), ("SLSTR_", "slstr"), ("SEVIRI", "seviri")):
        if product.startswith(prefix):
            return family
    return "other"


def comparable_viirs(product):
    return product.startswith(("VIIRS_NOAA20_", "VIIRS_NOAA21_"))


def contribution(row, eligible):
    state, district = row["state_lgd_code"], row["district_lgd_code"]
    areas = [INDIA]
    if state:
        areas.append(f"state/{state}")
        if district:
            areas.append(f"district/{district}")
    product, frp = row["product"], row["frp_mw"]
    frp = frp if eligible and frp is not None and math.isfinite(frp) else None
    return areas, sensor(product), comparable_viirs(product), frp


def add_metrics(totals, all_land, eligible, count, minimum, maximum):
    totals[0] += all_land
    totals[1] += eligible
    totals[2] += count
    if count:
        totals[3] = minimum if totals[3] is None else min(totals[3], minimum)
        totals[4] = maximum if totals[4] is None else max(totals[4], maximum)


def empty_metrics():
    return [0, 0, 0, None, None]


def scan_day(db, day, selection, recent):
    daily = defaultdict(empty_metrics)
    timeline = []
    start = as_datetime(date.fromisoformat(day))

    def collect(row, eligible):
        anchor = row["anchor_time"]
        local_day = anchor.astimezone(IST).date().isoformat()
        areas, family, comparable, frp = contribution(row, eligible)
        for area in areas:
            if anchor >= ARCHIVE_START:
                add_metrics(daily[local_day, area, family, comparable], 1, eligible, frp is not None, frp, frp)
            if recent:
                timeline.append((epoch_us(anchor), local_day, area, family, comparable, eligible, frp))

    for _ in observations(db, start, start + DAY, sentinel_years=None, area_counts=collect, **selection):
        pass
    return daily, timeline


def replace_day(cache, day, revision, daily, timeline, keep_recent):
    before = {tuple(row[:4]): list(row[4:]) for row in cache.execute(
        "SELECT local_day, area, family, comparable, all_land, eligible, frp_count, frp_min, frp_max "
        "FROM daily WHERE utc_day = ?", (day,))}
    dirty = {(area, local_day) for local_day, area, family, comparable in before.keys() | daily.keys()
             if before.get((local_day, area, family, comparable)) != daily.get((local_day, area, family, comparable))}
    cache.executemany("INSERT OR IGNORE INTO dirty VALUES (?, ?)", dirty)
    cache.execute("DELETE FROM daily WHERE utc_day = ?", (day,))
    cache.execute("DELETE FROM recent WHERE utc_day = ?", (day,))
    cache.executemany("INSERT INTO daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                      ((day, *key, *metrics) for key, metrics in daily.items()))
    cache.executemany("INSERT INTO recent VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ((day, *row) for row in timeline))
    if revision is None:
        cache.execute("DELETE FROM inputs WHERE utc_day = ?", (day,))
    else:
        cache.execute("INSERT OR REPLACE INTO inputs VALUES (?, ?, ?)", (day, revision, keep_recent))


@contextmanager
def refreshed_cache(path, db, revisions, cutoff, **selection):
    # The cache can be removed and rebuilt. Keep dirty keys until the public
    # pointer commits, so a retry can reuse the cache without losing changes.
    first_recent = (cutoff - 7 * DAY).date().isoformat()
    with closing(sqlite3.connect(path)) as cache:
        cache.executescript(SCHEMA)
        previous = {day: (key, recent) for day, key, recent in cache.execute("SELECT * FROM inputs")}
        with cache:
            for day, key in revisions.items():
                keep_recent = day >= first_recent
                before = previous.get(day)
                if before is None or key != before[0] or keep_recent and not before[1]:
                    daily, timeline = scan_day(db, day, selection, keep_recent)
                    replace_day(cache, day, key, daily, timeline, keep_recent)
            for day in previous.keys() - revisions.keys():
                replace_day(cache, day, None, {}, [], False)
            cache.execute("DELETE FROM recent WHERE utc_day < ?", (first_recent,))
            cache.execute("UPDATE inputs SET recent = 0 WHERE recent = 1 AND utc_day < ?", (first_recent,))
        yield cache
        with cache:
            cache.execute("DELETE FROM dirty")


def rolling(cache, cutoff, duration):
    lower = cutoff - duration
    first_full_day, end_day = lower.date() + DAY, cutoff.date()
    if first_full_day >= end_day or lower < ARCHIVE_START:
        return cache.execute(RECENT_METRICS, (epoch_us(lower), epoch_us(cutoff)))
    # Whole UTC days already have counts split by IST date. Read individual
    # timestamps only from the two UTC partitions the rolling window cuts.
    return chain(
        cache.execute(RECENT_METRICS, (epoch_us(lower), epoch_us(as_datetime(first_full_day)) - 1)),
        cache.execute("""
            SELECT local_day, area, family, comparable, all_land, eligible, frp_count, frp_min, frp_max
            FROM daily WHERE utc_day >= ? AND utc_day < ?
        """, (first_full_day.isoformat(), end_day.isoformat())),
        cache.execute(RECENT_METRICS, (epoch_us(as_datetime(end_day)) - 1, epoch_us(cutoff))),
    )


def partial_day(cache, cutoff):
    today = cutoff.astimezone(IST).date()
    start = max(ARCHIVE_START, datetime.combine(today, datetime.min.time(), IST))
    # The current local date includes its first instant and the map cutoff.
    return cache.execute(RECENT_METRICS, (epoch_us(start) - 1, epoch_us(cutoff)))


def load_history(cache, area, start, end):
    return cache.execute("""
        SELECT local_day, area, family, comparable, all_land, eligible, frp_count, frp_min, frp_max
        FROM daily WHERE area = ? AND local_day >= ? AND local_day < ?
        ORDER BY local_day, family, comparable, utc_day
    """, (area, start.isoformat(), end.isoformat()))
