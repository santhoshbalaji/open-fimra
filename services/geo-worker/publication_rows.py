"""Select installation observations and freshness from one database snapshot."""

import json
import math
from datetime import UTC, datetime, timedelta
from itertools import groupby

from psycopg.rows import dict_row
from shapely import intersects_xy

POINT_SOURCES = ("firms", "noaa_nodd", "cdse")
SOURCES = (*POINT_SOURCES, "lsasaf")
# The value of detection_copy_window() in the database.
LINK_WINDOW = timedelta(minutes=4)

ROOT_FIELDS = """id, observed_at, geom, source, product, source_key, satellite, instrument,
           scan_m, track_m, brightness_k, frp_mw, confidence, day_night"""
PERIOD_ROOTS = f"""
    SELECT {ROOT_FIELDS}
    FROM detections d
    WHERE d.observed_at >= %(start)s AND d.observed_at < %(end)s
      AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s)
      AND NOT EXISTS (SELECT FROM detection_links l
                      WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at))
"""
OBSERVATIONS = """
WITH roots AS MATERIALIZED ({roots}), members AS (
    SELECT r.id AS hotspot_id, r.observed_at AS anchor_time, r.* FROM roots r
    UNION ALL
    SELECT r.id, r.observed_at, d.id, d.observed_at, d.geom, d.source, d.product, d.source_key, d.satellite,
           d.instrument, d.scan_m, d.track_m, d.brightness_k, d.frp_mw, d.confidence, d.day_night
    FROM roots r
    JOIN detection_links l ON (l.primary_id, l.primary_observed_at) = (r.id, r.observed_at)
    JOIN detections d ON (d.id, d.observed_at) = (l.detection_id, l.observed_at)
    WHERE d.observed_at >= %(link_start)s AND d.observed_at < %(link_end)s
      AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s)
)
SELECT m.hotspot_id, m.anchor_time, m.id, m.observed_at, m.source, m.product, m.source_key,
       m.satellite, m.instrument, m.scan_m, m.track_m, m.brightness_k, m.frp_mw,
       m.confidence, m.day_night, ST_X(m.geom) AS longitude, ST_Y(m.geom) AS latitude,
       CASE WHEN (e.threshold_version, e.reference_version, e.share_method_version)
              = (%(version)s, %(reference_version)s, %(share_method_version)s)
            THEN e.in_tree_cover END AS in_tree_cover,
       CASE WHEN (e.threshold_version, e.reference_version, e.share_method_version)
              = (%(version)s, %(reference_version)s, %(share_method_version)s)
            THEN e.tree_cover_share END AS tree_cover_share,
       forest.detection_id IS NOT NULL AS recorded_forest,
       steady.detection_id IS NOT NULL AS steady_heat,
       CASE WHEN %(fixed_sites)s THEN fixed_heat_cell(m.geom) END AS heat_cell,
       {admin_fields}
FROM members m
LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (m.id, m.observed_at)
    AND e.observed_at >= %(link_start)s AND e.observed_at < %(link_end)s
LEFT JOIN detection_recorded_forest forest ON (forest.detection_id, forest.observed_at) = (m.id, m.observed_at)
    AND forest.observed_at >= %(link_start)s AND forest.observed_at < %(link_end)s
LEFT JOIN detection_steady_heat steady ON (steady.detection_id, steady.observed_at) = (m.id, m.observed_at)
    AND steady.observed_at >= %(link_start)s AND steady.observed_at < %(link_end)s
{admin_join}
ORDER BY m.hotspot_id, m.id
"""

ADMIN_FIELDS = ("state", "state_lgd_code", "district", "district_lgd_code")
ADMIN_LOOKUP = """
LEFT JOIN LATERAL (
    SELECT state_name, state_lgd_code, district_name, district_lgd_code
    FROM fire_map_admin_assignments a
    WHERE (a.detection_id, a.observed_at, a.source_version) = (m.hotspot_id, m.anchor_time, %(admin_version)s)
    LIMIT 1
) admin ON true
"""

POINT_FIELDS = (
    "longitude", "latitude", "source", "product", "satellite", "instrument",
    "scan_m", "track_m", "brightness_k", "frp_mw", "confidence", "day_night",
    "tree_cover_share",
)


def utc_text(value):
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z") if value else None


def as_datetime(day):
    return datetime.combine(day, datetime.min.time(), UTC)


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def settings(db):
    threshold = db.execute("""
        SELECT t.* FROM fire_map_threshold_setting s JOIN fire_map_thresholds t USING (version)
    """).fetchone()
    if threshold is None:
        raise ValueError("Set the active tree-cover threshold before publishing")
    sites = db.execute("""
        SELECT grid_x, grid_y FROM fixed_heat_sites
        WHERE active AND review_status = 'confirmed' ORDER BY grid_x, grid_y
    """).fetchall()
    return threshold, sorted((site["grid_x"], site["grid_y"]) for site in sites)


def counted(row):
    """Say whether a hotspot counts: at least half its pixel is tree cover, or recorded forest.

    A place that is hot all year never counts, because its heat is not a forest fire.
    None means that the tree cover is not known. The other rules wait for it too,
    because each published point gives its tree cover.
    """
    if row["in_tree_cover"] is None:
        return None
    return (row["in_tree_cover"] or row["recorded_forest"]) and not row["steady_heat"]


def representative_rank(row):
    # A late standard product takes over when it has current enrichment.
    source, product = row["source"], row["product"]
    preference = (0 if product.endswith("_SP") else 1) if source == "firms" else 2
    return row["in_tree_cover"] is None, preference, row["id"]


def linked_records(db, roots, start, end, threshold, sites, mask, admin_version=None, **keys):
    """Read each hotspot with all its records, and choose the record that stands for it on the map."""
    params = dict(threshold, start=start, end=end, link_start=start - LINK_WINDOW,
                  link_end=end + LINK_WINDOW, sources=list(POINT_SOURCES), fixed_sites=bool(sites),
                  admin_version=admin_version, **keys)
    fixed = set(sites)
    sql = OBSERVATIONS.format(
        roots=roots,
        admin_fields=("admin.state_name AS state, admin.state_lgd_code::text, "
                      "admin.district_name AS district, admin.district_lgd_code::text"
                      if admin_version else ", ".join(f"NULL::text AS {field}" for field in ADMIN_FIELDS)),
        admin_join=ADMIN_LOOKUP if admin_version else "",
    )
    with db.cursor("fire_map_observations", row_factory=dict_row) as cursor:
        cursor.itersize = 8192
        cursor.execute(sql, params)
        for hotspot_id, linked in groupby(cursor, key=lambda row: row["hotspot_id"]):
            records = list(linked)
            covered = [row for row in records if intersects_xy(mask, row["longitude"], row["latitude"])]
            if not covered:
                continue
            best = min(covered, key=representative_rank)
            fixed_heat = bool(fixed) and any(tuple(row["heat_cell"]) in fixed for row in covered)
            yield hotspot_id, records, covered, best, fixed_heat


def observations(db, start, end, threshold, sites, mask, sentinel_years, admin_version=None, *, area_counts=None,
                 include_inputs=False, moved=frozenset()):
    """Classify each hotspot. The farmland rule names the ones in moved, which count as other land."""
    for hotspot_id, records, covered, best, fixed_heat in linked_records(
        db, PERIOD_ROOTS, start, end, threshold, sites, mask, admin_version,
    ):
        flag = counted(best)
        if flag and hotspot_id in moved:
            flag = False
        if area_counts is not None and not fixed_heat:
            area_counts(best, bool(flag))
        # The published classes kept their first names. See counted() for what they hold.
        classification = {True: "in_tree_cover", False: "outside_tree_cover", None: "unclassified"}[flag]
        if sentinel_years is None:
            continue
        if best["source"] == "cdse":
            sentinel_years.add(best["observed_at"].year)
        point = None
        if flag and not fixed_heat:
            sentinel_years.update(row["observed_at"].year for row in records if row["source"] == "cdse")
            point = {
                field: (None if isinstance(best[field], float) and not math.isfinite(best[field]) else best[field])
                for field in (*POINT_FIELDS, *ADMIN_FIELDS)
            }
            point.update(
                hotspot_id=str(hotspot_id), observed_at=best["anchor_time"],
                source_records=compact([
                    {"id": str(row["id"]), "source": row["source"], "product": row["product"],
                     "satellite": row["satellite"], "observed_at": utc_text(row["observed_at"])}
                    for row in records
                ]),
            )
            if include_inputs:
                fields = tuple(field for field in POINT_FIELDS if field != "tree_cover_share")
                # Agencies that list their units by district route each record by the hotspot's district.
                place = {field: best[field] for field in ("state_lgd_code", "district_lgd_code") if best[field]}
                point["inputs"] = [
                    {"schema_version": 1, "source_key": row["source_key"], "observed_at": utc_text(row["observed_at"]),
                     **{field: (None if isinstance(row[field], float) and not math.isfinite(row[field])
                                else row[field]) for field in fields}, **place}
                    for row in covered if counted(row)
                ]
        yield best["anchor_time"], best["latitude"], best["longitude"], classification, best["source"], point


FRESHNESS = """
WITH runs AS MATERIALIZED (
    SELECT id, kind, source, product, started_at, status, fetched_at, latest_observed_at,
           latest_by_satellite, coverage_key, window_start, window_end
    FROM ingest_runs WHERE workspace_id IS NULL AND source = ANY(%s)
      AND (installation_poll AND kind = 'poll' OR coverage_key IS NOT NULL AND kind = 'backfill')
), stats AS (
    SELECT kind, source, product,
           max(fetched_at) FILTER (WHERE status = 'succeeded') AS last_success_at,
           max(latest_observed_at) FILTER (WHERE status = 'succeeded') AS newest_observation_at
    FROM runs GROUP BY kind, source, product
), recent AS (
    SELECT DISTINCT ON (kind, source, product)
           kind, source, product, status, started_at
    -- A skipped poll made no request, so it does not replace the last real attempt.
    FROM runs WHERE status NOT IN ('running', 'skipped')
    ORDER BY kind, source, product, started_at DESC, id DESC
), satellites AS (
    SELECT kind, source, product, name AS satellite,
           max(observed_at::timestamptz) AS newest_observation_at
    FROM runs CROSS JOIN LATERAL jsonb_each_text(latest_by_satellite) AS sat(name, observed_at)
    WHERE status = 'succeeded' GROUP BY kind, source, product, name
), gaps AS (
    SELECT kind, source, product, min(window_start) AS first, max(window_end) AS last,
           count(DISTINCT (window_start, window_end)) AS windows,
           range_agg(tstzrange(window_start, window_end, '[)')) AS intervals
    FROM runs r
    WHERE kind = 'backfill' AND status = 'failed' AND window_end > window_start
      AND NOT EXISTS (
        SELECT FROM ingest_runs ok WHERE ok.kind = 'backfill' AND ok.workspace_id IS NULL
          AND ok.status = 'succeeded' AND ok.source = r.source AND ok.product = r.product
          AND ok.coverage_key = r.coverage_key AND ok.window_start <= r.window_start
          AND ok.window_end >= r.window_end
    )
    GROUP BY kind, source, product
)
SELECT s.*, r.status, r.started_at AS last_attempt_at, sat.satellite,
       sat.newest_observation_at AS satellite_observation_at, g.first, g.last, g.windows, g.intervals
FROM stats s LEFT JOIN recent r USING (kind, source, product)
LEFT JOIN satellites sat USING (kind, source, product)
LEFT JOIN gaps g USING (kind, source, product)
ORDER BY s.source, s.product, s.kind, sat.satellite
"""


def product_satellites(product):
    for prefix, names in {
        "VIIRS_NOAA20": ["NOAA-20"], "VIIRS_NOAA21": ["NOAA-21"],
        "VIIRS_SNPP": ["Suomi NPP"], "MODIS": ["Terra", "Aqua"],
        "SEVIRI": ["Meteosat-9"], "SLSTR_S3A": ["Sentinel-3A"],
        "SLSTR_S3B": ["Sentinel-3B"],
    }.items():
        if product.startswith(prefix):
            return names
    return ["Unknown"]


def satellite_name(value):
    aliases = {
        "1": "NOAA-20", "2": "NOAA-21", "N20": "NOAA-20", "N21": "NOAA-21",
        "N": "Suomi NPP", "SNPP": "Suomi NPP", "T": "Terra", "A": "Aqua",
        "S3A": "Sentinel-3A", "S3B": "Sentinel-3B",
    }
    return aliases.get(value.upper(), value)


def freshness(db, as_of):
    def timestamps(success, observed):
        return {
            "last_success_at": utc_text(success),
            "newest_observation_at": utc_text(observed),
            "delay_seconds": max(0, int((as_of - observed).total_seconds())) if observed else None,
        }

    feeds = []
    rows = db.execute(FRESHNESS, (list(SOURCES),)).fetchall()
    for (source, product, kind), grouped in groupby(rows, lambda row: (row["source"], row["product"], row["kind"])):
        items = list(grouped)
        row = items[0]
        success = row["last_success_at"]
        unreported = {name: None for name in product_satellites(product)}
        satellites = {}
        for item in items:
            if item["satellite"]:
                name = satellite_name(item["satellite"])
                observed = item["satellite_observation_at"]
                satellites[name] = max(observed, satellites.get(name, observed))
        # Backfill runs have no time for each satellite. The poll of the same
        # product adds newer records, so stop at the newest record of the backfill.
        if kind == "backfill" and product.startswith("MODIS") and row["newest_observation_at"]:
            for name, aliases in (("Terra", ["T", "Terra"]), ("Aqua", ["A", "Aqua"])):
                newest = db.execute("""
                    SELECT observed_at FROM detections
                    WHERE source = %s AND product = %s AND satellite = ANY(%s) AND workspace_id IS NULL
                      AND observed_at <= %s
                    ORDER BY observed_at DESC LIMIT 1
                """, (source, product, aliases, row["newest_observation_at"])).fetchone()
                if newest:
                    satellites[name] = newest["observed_at"]
        if satellites and set(unreported) == {"Unknown"}:
            unreported.clear()
        if not satellites and len(unreported) == 1:
            unreported[next(iter(unreported))] = row["newest_observation_at"]
        unreported.update(satellites)
        known_gaps = []
        if row["status"] == "failed" and kind == "poll":
            known_gaps.append({"reason": "poll_failed", "since": utc_text(success or row["last_attempt_at"])})
        if row["windows"]:
            known_gaps.append({"reason": "unresolved_archive_windows", "from": utc_text(row["first"]),
                               "to": utc_text(row["last"]), "windows": row["windows"],
                               "intervals": [[utc_text(span.lower), utc_text(span.upper)]
                                             for span in row["intervals"]]})
        feeds.append({
            "source": source, "product": product, "kind": kind, "status": row["status"] or "pending",
            "last_attempt_at": utc_text(row["last_attempt_at"]),
            **timestamps(success, row["newest_observation_at"]),
            "known_gaps": known_gaps,
            "satellites": [
                {"satellite": name, **timestamps(success, observed), "known_gaps": known_gaps}
                for name, observed in sorted(unreported.items())
            ],
        })
    return {
        "as_of": utc_text(as_of), "feeds": feeds,
        "coverage_note": "Successful polls can contain zero detections. Cloud and satellite pass coverage are unknown.",
    }
