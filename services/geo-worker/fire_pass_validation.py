"""Compare expected local scan times with FIRMS and NOAA NODD detections."""

from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import timedelta
from statistics import median

from psycopg.rows import dict_row

from fire_pass_inventory import load_elements
from orbit_elements import BY_NAME, MAX_AGE, utc
from orbit_prediction import local_scan, orbits
from publication_rows import satellite_name

# A matching interval reflects reported time precision. This additional
# margin measures moderate orbit/swath model errors without spanning orbits.
MATCH_MARGIN = timedelta(seconds=120)
SEARCH_PAD = MATCH_MARGIN + timedelta(seconds=40)
VALIDATION_SOURCES = ("firms", "noaa_nodd")


def observed_window(row):
    when = row["observed_at"]
    if row["source"] == "firms":
        return when, when + timedelta(minutes=1)
    try:
        start, end = utc(row["granule_start"]), utc(row["granule_end"])
    except (TypeError, ValueError):
        return None
    if when != start or not timedelta(0) < end - start <= timedelta(minutes=3):
        return None
    return start, end


def window_residual(instant, start, end):
    """Signed seconds from the closest instant in the reported window."""
    return (instant - min(max(instant, start), end)).total_seconds()


def validate(db, start, end, limit):
    groups, catalogs = defaultdict(Counter), {}
    offsets, residuals = defaultdict(list), defaultdict(list)
    for source in VALIDATION_SOURCES:
        with db.cursor(row_factory=dict_row) as cursor:
            cursor.execute("""
                SELECT observed_at, satellite, ST_X(geom) AS lon, ST_Y(geom) AS lat,
                       raw->>'granule_start' AS granule_start, raw->>'granule_end' AS granule_end,
                       source
                FROM detections
                WHERE observed_at >= %s AND observed_at < %s AND workspace_id IS NULL
                  AND source = %s
                ORDER BY observed_at, id LIMIT %s
            """, (start, end, source, limit + 1))
            rows = cursor.fetchmany(limit + 1)
        for row in rows[:limit]:
            name = satellite_name((row["satellite"] or "Unknown").strip())
            group = source, name
            groups[group]["detections"] += 1
            if len(rows) > limit:
                groups[group]["source_limit_reached"] = True
            sat = BY_NAME.get(name)
            if sat is None:
                groups[group]["unsupported_satellite"] += 1
                continue
            window = observed_window(row)
            if window is None:
                groups[group]["missing_observation_time"] += 1
                continue
            a, b = window
            left, right = a - SEARCH_PAD, b + SEARCH_PAD
            if sat.retired and a >= sat.retired:
                groups[group]["retired"] += 1
                continue
            if sat not in catalogs:
                elements = load_elements(db, sat, start - SEARCH_PAD, end + SEARCH_PAD + timedelta(minutes=3))
                orbit_list = sorted(orbits(elements, start - SEARCH_PAD, end + SEARCH_PAD + timedelta(minutes=3)),
                                    key=lambda orbit: orbit.node)
                catalogs[sat] = elements, orbit_list, [orbit.node for orbit in orbit_list]
            elements, orbit_list, nodes = catalogs[sat]
            i = max(0, bisect_right(nodes, left) - 2)
            j = bisect_right(nodes, right)
            hits = [scan for orbit in orbit_list[i:j]
                    if orbit.next_node > left
                    if (scan := local_scan(orbit, row["lon"], row["lat"], left, right)) is not None]
            best = min(hits, key=lambda scan: abs(window_residual(scan.time, a, b)), default=None)
            if best is None or abs(window_residual(best.time, a, b)) > MATCH_MARGIN.total_seconds():
                if any(left - MAX_AGE <= e.epoch <= right + MAX_AGE for e in elements):
                    groups[group]["unmatched"] += 1
                else:
                    groups[group]["missing_elements"] += 1
                continue
            groups[group]["matched"] += 1
            groups[group][f"matched_{best.confidence}"] += 1
            offsets[group].append((best.time - a).total_seconds())
            residuals[group].append(abs(window_residual(best.time, a, b)))

    report = []
    for (source, sat), counts in sorted(groups.items()):
        key = source, sat
        matched, total = counts["matched"], counts["detections"]
        report.append({
            "source": source, "satellite": sat, **counts,
            "matched": matched, "match_rate": matched / total,
            "offset_from_observed_start_seconds": {
                "min": round(min(offsets[key]), 3),
                "median": round(median(offsets[key]), 3),
                "max": round(max(offsets[key]), 3),
                "median_absolute_interval_residual": round(median(residuals[key]), 3),
            } if matched else None,
        })
    return report
