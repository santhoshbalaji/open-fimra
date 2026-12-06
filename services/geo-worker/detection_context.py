"""Private, versioned terrain, land cover, settlement and fixed-heat enrichment."""

from datetime import datetime, timezone
import hashlib
import json
import time

import shapely

from pixel_footprints import RECTANGLE_METHODS
from publication_event_inputs import current_page_event

# Match the source overrides and eligible instruments used for shared detection
# footprints. SEVIRI's native footprints are deliberately outside this job.
INPUT = """
    SELECT e.footprint_method, e.footprint_version, ST_AsBinary(e.generated_footprint) AS footprint
    FROM detection_enrichment e
    JOIN LATERAL (
        SELECT source, instrument, product FROM detections d
        WHERE (d.id, d.observed_at) = (e.detection_id, e.observed_at) LIMIT 1
    ) d ON d.source <> 'lsasaf' AND upper(d.instrument) IS DISTINCT FROM 'SEVIRI'
          AND (d.source IN ('cdse', 'nodd', 'noaa_nodd')
               OR upper(d.instrument) IN ('VIIRS', 'MODIS', 'SLSTR')
               OR (d.source = 'firms' AND split_part(d.product, '_', 1) IN ('VIIRS', 'MODIS')))
    WHERE (e.detection_id, e.observed_at) = (keys.detection_id, keys.observed_at)
      AND e.generated_footprint IS NOT NULL
"""
PENDING = f"""
    WITH keys AS MATERIALIZED (
        SELECT detection_id, observed_at FROM detection_footprint_context_pending
        ORDER BY detection_id, observed_at LIMIT %s FOR UPDATE SKIP LOCKED
    )
    SELECT keys.*, input.* FROM keys LEFT JOIN LATERAL ({INPUT}) input ON true
"""

ARCHIVE = """
    WITH keys AS MATERIALIZED (
        SELECT detection_id, observed_at FROM detection_enrichment
        WHERE (detection_id, observed_at) > (%s, %s) AND generated_footprint IS NOT NULL
        ORDER BY detection_id, observed_at LIMIT %s
    )
    SELECT keys.*, input.*, c.fixed_heat_catalog_sha256 AS previous_catalog
    FROM keys
    LEFT JOIN detection_footprint_context c ON
        (c.detection_id, c.observed_at, c.reference_version) = (keys.detection_id, keys.observed_at, %s)
    LEFT JOIN LATERAL (
        {input}
        AND (c.footprint_version IS NULL OR (%s AND c.fixed_heat_catalog_sha256 <> %s))
        {scope}
    ) input ON true
    ORDER BY keys.detection_id, keys.observed_at
"""
ARCHIVE_SCOPE = f"""AND EXISTS (
    SELECT 1 FROM fire_event_members m
    WHERE (m.detection_id, m.observed_at) = (keys.detection_id, keys.observed_at)
      AND {current_page_event('m.event_id')}
)"""

COLUMNS = (
    ("detection_id", "bigint"), ("observed_at", "timestamptz"),
    ("footprint_version", "text"),
    ("elevation_min_m", "integer"), ("elevation_mean_m", "double precision"), ("elevation_max_m", "integer"),
    ("slope_mean_deg", "double precision"), ("slope_max_deg", "double precision"),
    ("aspect_deg", "double precision"), ("flat", "boolean"),
    ("elevation_coverage", "double precision"), ("slope_coverage", "double precision"),
    ("land_cover_shares", "jsonb"), ("fixed_heat_distance_m", "double precision"),
    ("fixed_heat_detector_version", "text"), ("settlement_band", "smallint"),
)
COLUMN_NAMES = ", ".join(name for name, _ in COLUMNS)
CONFLICT = "ON CONFLICT (detection_id, observed_at, reference_version)"
WRITE = f"""
    INSERT INTO detection_footprint_context ({COLUMN_NAMES}, reference_version, fixed_heat_catalog_sha256)
    SELECT {COLUMN_NAMES}, %s, %s
    FROM jsonb_to_recordset(%s) AS batch({', '.join(f'{name} {kind}' for name, kind in COLUMNS)})
    {CONFLICT}
"""
UPDATE = "DO UPDATE SET " + ", ".join(
    f"{name} = EXCLUDED.{name}" for name in (*(name for name, _ in COLUMNS[2:]), "fixed_heat_catalog_sha256")
)
REFRESH_HEAT = """
    UPDATE detection_footprint_context c
    SET fixed_heat_distance_m = batch.fixed_heat_distance_m,
        fixed_heat_detector_version = batch.fixed_heat_detector_version,
        fixed_heat_catalog_sha256 = %s
    FROM jsonb_to_recordset(%s) AS batch(
        detection_id bigint, observed_at timestamptz, fixed_heat_distance_m double precision,
        fixed_heat_detector_version text, previous_catalog text
    )
    WHERE (c.detection_id, c.observed_at, c.reference_version) = (batch.detection_id, batch.observed_at, %s)
      AND c.fixed_heat_catalog_sha256 = decode(batch.previous_catalog, 'hex')
"""
CONSUME = """
    DELETE FROM detection_footprint_context_pending p
    USING jsonb_to_recordset(%s) AS batch(detection_id bigint, observed_at timestamptz)
    WHERE (p.detection_id, p.observed_at) = (batch.detection_id, batch.observed_at)
"""

FIRST_KEY = (0, datetime.fromtimestamp(0, timezone.utc))
DEFAULT_RATE = 250
ARCHIVE_SCAN_RATE = 5000
LIVE_BATCH_SIZE = 100


class FixedHeatCatalog:
    """An immutable in-process snapshot of active, confirmed 500 m cells."""

    def __init__(self, conn):
        rows = conn.execute("""
            SELECT grid_x, grid_y, detector_version, reference_version, share_method_version
            FROM fixed_heat_sites
            WHERE active AND review_status = 'confirmed'
            ORDER BY grid_x, grid_y
        """).fetchall()
        self.digest = hashlib.sha256(json.dumps(rows, separators=(",", ":"), sort_keys=True).encode()).digest()
        self.versions = [row["detector_version"] for row in rows]
        self.tree = shapely.STRtree([
            shapely.box(r["grid_x"] * 500, r["grid_y"] * 500, (r["grid_x"] + 1) * 500, (r["grid_y"] + 1) * 500)
            for r in rows
        ])

    def nearest(self, footprint):
        if not len(self.tree):
            return {"fixed_heat_distance_m": None, "fixed_heat_detector_version": None}
        indices, distances = self.tree.query_nearest(footprint, return_distance=True)
        return {"fixed_heat_distance_m": float(distances[0]), "fixed_heat_detector_version": self.versions[min(indices)]}


def detection_key(row):
    return {"detection_id": row["detection_id"], "observed_at": row["observed_at"].isoformat()}


def write_context(conn, rasters, version, catalog, rows, *, live=False):
    inserts, refreshes = [], []
    for row in rows:
        if row["footprint"] is None:
            continue
        footprint = rasters.project(row["footprint"])
        context = detection_key(row) | catalog.nearest(footprint)
        if not live and row["previous_catalog"] is not None:
            refreshes.append(context | {"previous_catalog": row["previous_catalog"].hex()})
        else:
            rectangle = row["footprint_method"] in RECTANGLE_METHODS
            inserts.append(context | rasters.sample(footprint, rectangle=rectangle)
                           | {"footprint_version": row["footprint_version"]})
    changed = 0
    if inserts:
        changed += conn.execute(WRITE + (UPDATE if live else "DO NOTHING"),
                                (version, catalog.digest, json.dumps(inserts, allow_nan=False))).rowcount
    if refreshes:
        changed += conn.execute(REFRESH_HEAT, (catalog.digest, json.dumps(refreshes), version)).rowcount
    return changed


def live_batch(conn, rasters, version, limit=LIVE_BATCH_SIZE):
    with conn.transaction():
        rows = conn.execute(PENDING, (limit,)).fetchall()
        if rows:
            write_context(conn, rasters, version, FixedHeatCatalog(conn), rows, live=True)
            conn.execute(CONSUME, (json.dumps([detection_key(row) for row in rows]),))
    return len(rows)


def archive_batch(conn, rasters, version, catalog, cursor, limit, *, refresh_fixed_heat=False, season_start=None):
    scoped = season_start is not None
    query = ARCHIVE.format(input=INPUT, scope=ARCHIVE_SCOPE if scoped else "")
    params = (*cursor, limit, version, refresh_fixed_heat, catalog.digest)
    rows = conn.execute(query, (*params, season_start) if scoped else params).fetchall()
    if not rows:
        return cursor, 0, 0
    last = rows[-1]
    changed = write_context(conn, rasters, version, catalog, rows)
    return (last["detection_id"], last["observed_at"]), len(rows), changed


def backfill(conn, rasters, version, limit, rate, *, refresh_fixed_heat=False, max_rows=None, season_start=None):
    start = time.monotonic()
    cursor = FIRST_KEY
    catalog = FixedHeatCatalog(conn)
    total = changed = 0
    while max_rows is None or total < max_rows:
        batch_start = time.monotonic()
        size = limit if max_rows is None else min(limit, max_rows - total)
        cursor, scanned, written = archive_batch(conn, rasters, version, catalog, cursor, size,
                                                  refresh_fixed_heat=refresh_fixed_heat, season_start=season_start)
        if not scanned:
            break
        total += scanned
        changed += written
        if total % 10_000 < scanned:
            print(f"Scanned {total:,} footprints, wrote {changed:,} ({version})", flush=True)
        delay = max(scanned / ARCHIVE_SCAN_RATE, written / rate)
        time.sleep(max(0, delay - (time.monotonic() - batch_start)))
    elapsed = time.monotonic() - start
    print(f"Scanned {total:,} footprints, wrote {changed:,} in {elapsed:.1f} s "
          f"({total / elapsed:,.0f} footprints/s, {version})", flush=True)
