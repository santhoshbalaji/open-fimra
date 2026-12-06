"""Publish archive detection recurrence from the Fire Map's eligible points."""

import math
import sqlite3
from collections import defaultdict
from contextlib import closing
from datetime import date, datetime, time, timedelta

from osgeo import gdal, ogr, osr
from pyproj import Transformer

from publication_area_cache import DAY, INDIA, IST
from publication_areas import bounds, current_season
from publication_briefs import MIN_SEASONS, PRIORITY_INDEX
from publication_files import digest
from publication_rows import as_datetime, compact, observations, product_satellites, utc_text

SCHEMA = 1
INDEX = "areas/recurrence/index.json"
TILES = "areas/recurrence/grid.pmtiles"
DISTRICT = "areas/recurrence/district/{lgd}.json"
CELL_METRES = 5_000
GRID = Transformer.from_crs(4326, 6933, always_xy=True)

CACHE = """
CREATE TABLE IF NOT EXISTS inputs (day TEXT PRIMARY KEY, revision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cells (
    day TEXT NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL, season INTEGER NOT NULL,
    PRIMARY KEY (x, y, day, season)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS cells_day ON cells (day);
CREATE TABLE IF NOT EXISTS areas (
    day TEXT NOT NULL, area TEXT NOT NULL, season INTEGER NOT NULL,
    PRIMARY KEY (area, day, season)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS areas_day ON areas (day);
"""


def archive_days(db, cutoff):
    """Use successful public archive receipts, including windows with no detections."""
    rows = db.execute("""
        SELECT stem, lower(span) AS start, upper(span) AS stop
        FROM (
            SELECT split_part(product, '_', 2) AS stem,
                   unnest(range_agg(tstzrange(window_start, window_end, '[)'))) AS span
            FROM ingest_runs
            WHERE workspace_id IS NULL AND kind = 'backfill' AND status = 'succeeded'
              AND coverage_key IS NOT NULL AND source IN ('firms', 'noaa_nodd')
              AND window_start < window_end AND window_end <= %s
              AND product ~ '^VIIRS_(SNPP|NOAA20|NOAA21)_'
            GROUP BY 1
        ) AS windows ORDER BY stem, start
    """, (cutoff,))
    days = defaultdict(list)
    for row in rows:
        satellite, = product_satellites(f'VIIRS_{row["stem"]}')
        start, stop = row["start"], row["stop"]
        day = start.date()
        while as_datetime(day) < stop:
            days[day].append((satellite, max(start, as_datetime(day)),
                              min(stop, as_datetime(day + DAY))))
            day += DAY
    return dict(sorted(days.items()))


def season_coverage(days, cutoff):
    """Combine satellite coverage and measure seasons at IST midnight boundaries."""
    windows = sorted((first, last) for spans in days.values() for _, first, last in spans)
    merged = []
    for first, last in windows:
        if merged and first <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], last))
        else:
            merged.append((first, last))

    seasons = {}
    for first, last in merged:
        first, last = first.astimezone(IST), last.astimezone(IST)
        for year in range(current_season(first.date()), current_season(last.date()) + 1):
            start, end = (datetime.combine(day, time.min, IST) for day in bounds(year))
            covered_from, covered_to = max(start, first), min(end, last)
            if covered_from >= covered_to:
                continue
            if year not in seasons:
                # A complete season fits inside a single merged window, with no gaps.
                complete = covered_from == start and covered_to == end
                status = "in progress" if cutoff < end else "partial"
                seasons[year] = {
                    "id": year, "label": f"{year}-{(year + 1) % 100:02}",
                    "first_day": covered_from.date().isoformat(), "complete": complete,
                    "status": "complete" if complete else status,
                }
            seasons[year]["last_day"] = (covered_to - timedelta(microseconds=1)).date().isoformat()
    return list(seasons.values())


def stationary_roots(db, days):
    if not days:
        return {}
    return {row["day"]: row["ids"] for row in db.execute("""
        SELECT m.root_at::date AS day, array_agg(DISTINCT m.root_id ORDER BY m.root_id) AS ids
        FROM fire_events e
        JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
        JOIN fire_event_members m ON m.event_id = e.event_id
        WHERE e.merged_into IS NULL AND r.summary->>'lineage_state' = 'current'
          AND r.summary->>'tier' = 'persistent_stationary_heat'
          AND m.root_at >= %s AND m.root_at < %s
        GROUP BY 1
    """, (as_datetime(min(days)), as_datetime(max(days) + DAY)))}


def recurrence_inputs(days, revisions, stationary, policy):
    return {
        day.isoformat(): digest([
            revisions.get(day, policy),
            [(satellite, utc_text(first), utc_text(last)) for satellite, first, last in spans],
            stationary.get(day),
        ])
        for day, spans in days.items()
    }


def scan_day(db, day, spans, stationary, selection):
    cells, areas = set(), set()
    stationary = set(stationary)
    start = as_datetime(day)

    def collect(row, eligible):
        if not eligible or row["hotspot_id"] in stationary or not row["product"].startswith("VIIRS_"):
            return
        satellite, = product_satellites(row["product"])
        stamp = row["anchor_time"]
        if not any(satellite == name and first <= stamp < last for name, first, last in spans):
            return
        local_day = stamp.astimezone(IST).date()
        year = current_season(local_day)
        season = year if local_day < bounds(year)[1] else 0
        x, y = GRID.transform(row["longitude"], row["latitude"])
        cells.add((math.floor(x / CELL_METRES), math.floor(y / CELL_METRES), season))
        areas.add((INDIA, season))
        if code := row["district_lgd_code"]:
            areas.add((f"district/{code}", season))

    for _ in observations(db, start, start + DAY, sentinel_years=None, area_counts=collect, **selection):
        pass
    return cells, areas


def refresh(cache, db, revisions, days, stationary, selection):
    cache.executescript(CACHE)
    old = dict(cache.execute("SELECT day, revision FROM inputs"))
    for stamp in sorted(old.keys() | revisions.keys()):
        revision = revisions.get(stamp)
        if revision == old.get(stamp):
            continue
        with cache:
            cache.execute("DELETE FROM cells WHERE day = ?", (stamp,))
            cache.execute("DELETE FROM areas WHERE day = ?", (stamp,))
            if revision is None:
                cache.execute("DELETE FROM inputs WHERE day = ?", (stamp,))
                continue
            day = date.fromisoformat(stamp)
            cells, areas = scan_day(db, day, days[day], stationary.get(day, ()), selection)
            cache.executemany("INSERT INTO cells VALUES (?, ?, ?, ?)", ((stamp, *row) for row in sorted(cells)))
            cache.executemany("INSERT INTO areas VALUES (?, ?, ?)", ((stamp, *row) for row in sorted(areas)))
            cache.execute("INSERT OR REPLACE INTO inputs VALUES (?, ?)", (stamp, revision))


def write_grid(path, rows, priority=False):
    # EPSG:6933 grid lines follow meridians and parallels in Web Mercator.
    with gdal.config_options({"GDAL_NUM_THREADS": "1"}), gdal.ExceptionMgr(), ogr.ExceptionMgr(), osr.ExceptionMgr():
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(6933)
        with gdal.GetDriverByName("PMTiles").Create(
            str(path), 0, 0, 0, gdal.GDT_Unknown,
            ["NAME=Detection recurrence", "MINZOOM=5", "MAXZOOM=8", "MAX_SIZE=1000000"],
        ) as dataset:
            layer = dataset.CreateLayer("recurrence", srs, ogr.wkbPolygon)
            fields = ("years", "seasons", "repeated_seasons") if priority else ("years", "seasons")
            for field in fields:
                layer.CreateField(ogr.FieldDefn(field, ogr.OFTInteger))
            for x, y, *counts in rows:
                x0, y0 = x * CELL_METRES, y * CELL_METRES
                x1, y1 = x0 + CELL_METRES, y0 + CELL_METRES
                ring = ogr.Geometry(ogr.wkbLinearRing)
                for px, py in ((x0, y0), (x0, y1), (x1, y1), (x1, y0), (x0, y0)):
                    ring.AddPoint_2D(px, py)
                square = ogr.Geometry(ogr.wkbPolygon)
                square.AddGeometry(ring)
                feature = ogr.Feature(layer.GetLayerDefn())
                for field, count in zip(fields, counts, strict=True):
                    if field != "repeated_seasons" or count >= MIN_SEASONS:
                        feature.SetField(field, count)
                feature.SetGeometry(square)
                layer.CreateFeature(feature)


def repeated_districts(cache, places, qualifying):
    rows = cache.execute("""
        SELECT area, count(DISTINCT season) AS seasons FROM areas
        WHERE season IN (SELECT value FROM json_each(?)) AND area LIKE 'district/%'
        GROUP BY area HAVING seasons >= ?
    """, (compact(qualifying), MIN_SEASONS))
    ranked = sorted(((area, count) for area, count in rows if area in places),
                    key=lambda row: (-row[1], int(places[row[0]]["lgd_code"])))
    return [{
        **{field: places[area][field] for field in ("name", "lgd_code", "state_name", "state_lgd_code")},
        "seasons_with_detections": count,
    } for area, count in ranked]


def write_recurrence(output, stage, reuse, work, db, revisions, days, stationary, places, seasons,
                     *, priority_seasons=None, **selection):
    if reuse:
        for name in output.previous_files:
            if name.startswith("areas/recurrence/") or (priority_seasons is not None and name == PRIORITY_INDEX):
                output.reuse(name)
        return

    coverage = defaultdict(set)
    for day, spans in days.items():
        coverage[day.year].update(satellite for satellite, *_ in spans)
    with closing(sqlite3.connect(work / f"recurrence-v{SCHEMA}.sqlite3")) as cache:
        refresh(cache, db, revisions, days, stationary, selection)
        totals = {area: {"years": years, "seasons": seasons} for area, years, seasons in cache.execute("""
            SELECT area, count(DISTINCT substr(day, 1, 4)), count(DISTINCT nullif(season, 0))
            FROM areas GROUP BY area
        """)}
        priority = priority_seasons is not None
        empty = {"years": 0, "seasons": 0}
        has_grid = INDIA in totals
        output.put(INDEX, 15_000, {
            "schema_version": SCHEMA, "label": "Detection recurrence", "grid": {"epsg": 6933, "cell_metres": CELL_METRES},
            "coverage": {
                "first_year": min(coverage, default=None), "last_year": max(coverage, default=None),
                "satellites_by_year": {str(year): sorted(coverage[year]) for year in sorted(coverage)},
                "seasons": seasons, "complete_seasons": sum(season["complete"] for season in seasons),
            },
            "india": totals.get(INDIA, empty), "district_template": DISTRICT,
            "tiles": TILES if has_grid else None, "rights": "rights.json",
            **({"priority_seasons": priority_seasons} if priority else {}),
        })
        if priority:
            output.put(PRIORITY_INDEX, 60_000, {
                "schema_version": 1, "seasons_used": priority_seasons, "minimum_seasons": MIN_SEASONS,
                "tree_cover_share_min_percent": selection["threshold"]["tree_cover_threshold"],
                "districts": repeated_districts(cache, places, priority_seasons), "rights": "rights.json",
            })
        for area, place in places.items():
            if area.startswith("district/"):
                output.put(DISTRICT.format(lgd=place["lgd_code"]), 5_000, {
                    **{field: place[field] for field in ("name", "lgd_code", "state_name", "state_lgd_code")},
                    **totals.get(area, empty), "coverage": INDEX, "rights": "rights.json",
                })
        if has_grid:
            repeated = "" if not priority else """,
                count(DISTINCT CASE WHEN season IN (SELECT value FROM json_each(?)) THEN season END)
            """
            rows = cache.execute(f"""
                SELECT x, y, count(DISTINCT substr(day, 1, 4)), count(DISTINCT nullif(season, 0)){repeated}
                FROM cells GROUP BY x, y ORDER BY x, y
            """, (compact(priority_seasons),) if priority else ())
            path = stage / TILES
            path.parent.mkdir(parents=True, exist_ok=True)
            write_grid(path, rows, priority)
            output.move(TILES, path)
