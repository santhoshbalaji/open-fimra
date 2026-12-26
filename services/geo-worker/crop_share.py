"""Store how much of a satellite pixel is cropland, for the farmland rule of the public map.

Only VIIRS pixels on recorded forest with less than half tree cover need it. The
job reuses the land cover already stored for a pixel and samples the rest.
"""

import json
import time

import psycopg

from context_raster import land_cover_context
from detection_context import FIRST_KEY, detection_key
from pixel_footprints import FOOTPRINT_VERSION, RECTANGLE_METHODS

CROPLAND = "40"  # ESA WorldCover 2021 class.
# A pixel with at least half tree cover is on the map for its trees.
TREE_LIMIT = 50
BATCH_SIZE = 500
SCAN_RATE = 1000
LOCK_TIMEOUT, STATEMENT_TIMEOUT = "2s", "60s"
RETRIES, RETRY_SECONDS = 30, 10

ARCHIVE_KEYS = """
    SELECT detection_id, observed_at FROM detection_recorded_forest
    WHERE (detection_id, observed_at) > (%(after_id)s, %(after_time)s)
    ORDER BY detection_id, observed_at LIMIT %(limit)s
"""
LIVE_KEYS = """
    SELECT f.detection_id, f.observed_at
    FROM jsonb_to_recordset(%(batch)s) AS batch(detection_id bigint, observed_at timestamptz)
    JOIN detection_recorded_forest f USING (detection_id, observed_at)
"""
# Look up each key by itself, so that no table is read as a whole. A stored
# share for the current footprint and reference ends the work for its key.
# Do not ask here for a footprint that is not null: the planner then reads the
# whole index of shapes for every key. `save` leaves out a pixel without one.
WANTED = """
    WITH keys AS MATERIALIZED ({keys})
    SELECT keys.detection_id, keys.observed_at, e.footprint_method, e.footprint_version, e.footprint, c.land_cover_shares
    FROM keys
    LEFT JOIN LATERAL (
        SELECT footprint_version FROM detection_crop_share s
        WHERE (s.detection_id, s.observed_at) = (keys.detection_id, keys.observed_at)
          AND (s.reference_version, s.footprint_version) = (%(version)s, %(footprint_version)s) LIMIT 1
    ) stored ON true
    LEFT JOIN LATERAL (
        SELECT e.footprint_method, e.footprint_version, ST_AsBinary(e.generated_footprint) AS footprint
        FROM detection_enrichment e
        WHERE (e.detection_id, e.observed_at) = (keys.detection_id, keys.observed_at)
          AND stored.footprint_version IS NULL {limit}
          AND EXISTS (
              SELECT FROM detections d WHERE (d.id, d.observed_at) = (keys.detection_id, keys.observed_at)
                AND (upper(d.instrument) = 'VIIRS' OR d.product LIKE 'VIIRS%%') OFFSET 0)
        LIMIT 1
    ) e ON true
    LEFT JOIN LATERAL (
        SELECT c.land_cover_shares FROM detection_footprint_context c
        WHERE (c.detection_id, c.observed_at, c.reference_version)
              = (keys.detection_id, keys.observed_at, %(version)s)
          AND c.footprint_version = e.footprint_version LIMIT 1
    ) c ON true
    ORDER BY keys.detection_id, keys.observed_at
"""
ARCHIVE = WANTED.format(keys=ARCHIVE_KEYS, limit="AND e.tree_cover_share < %(tree_limit)s")
LIVE = WANTED.format(keys=LIVE_KEYS, limit="")
WRITE = """
    INSERT INTO detection_crop_share AS s
        (detection_id, observed_at, reference_version, footprint_version, crop_share, mapped_share)
    SELECT detection_id, observed_at, %s, footprint_version, crop_share, mapped_share
    FROM jsonb_to_recordset(%s) AS batch(
        detection_id bigint, observed_at timestamptz, footprint_version text,
        crop_share double precision, mapped_share double precision
    )
    ON CONFLICT (detection_id, observed_at) DO UPDATE
    SET reference_version = excluded.reference_version, footprint_version = excluded.footprint_version,
        crop_share = excluded.crop_share, mapped_share = excluded.mapped_share
"""


def shares(rasters, row):
    """Give the crop and mapped parts of a pixel, and whether stored land cover supplied them."""
    land = row["land_cover_shares"]
    stored = land is not None and CROPLAND in land and "unmapped" in land
    if not stored:
        land = land_cover_context(rasters.land_cover, rasters.project(row["footprint"]),
                                  rectangle=row["footprint_method"] in RECTANGLE_METHODS)
    return {"crop_share": min(1.0, land[CROPLAND]), "mapped_share": max(0.0, 1 - land["unmapped"])}, stored


def save(conn, rasters, version, rows):
    updates, reused = [], 0
    for row in rows:
        if row["footprint"] is not None:
            values, stored = shares(rasters, row)
            reused += stored
            updates.append(detection_key(row) | values | {"footprint_version": row["footprint_version"]})
    if updates:
        conn.execute(WRITE, (version, json.dumps(updates, allow_nan=False)))
    return len(updates), reused


def store_new(conn, rasters, version, rows):
    """Store the shares of new pixels, before their tree cover makes them ready to publish."""
    if not rows:
        return 0
    params = dict(batch=json.dumps([detection_key(row) for row in rows]), version=version,
                  footprint_version=FOOTPRINT_VERSION)
    return save(conn, rasters, version, conn.execute(LIVE, params).fetchall())[0]


def live_source(conn, rasters, version):
    """Say how to sample new pixels. A database that is not ready for it must not stop the live worker."""
    if rasters is None:
        return None
    ready = conn.execute("""
        SELECT COALESCE(has_table_privilege(to_regclass('detection_crop_share'), 'INSERT')
               AND has_table_privilege(to_regclass('detection_crop_share'), 'SELECT')
               AND has_table_privilege(to_regclass('detection_crop_share'), 'UPDATE'), false) AS ready
    """).fetchone()["ready"]
    if not ready:
        print("Crop shares of new pixels are not stored: apply the migration and the grants, "
              "restart, then run crop-share", flush=True)
        return None
    return rasters, version


def patiently(step, retries=RETRIES, wait=RETRY_SECONDS):
    """Give way to live work: try again after a lock timeout, a slow statement or a deadlock."""
    for attempt in range(retries + 1):
        try:
            return step()
        except (psycopg.errors.LockNotAvailable, psycopg.errors.QueryCanceled, psycopg.errors.DeadlockDetected) as error:
            if attempt == retries:
                raise
            print(f"The database is busy (SQLSTATE {error.sqlstate}). Trying again in {wait} s", flush=True)
            time.sleep(wait)


def backfill(conn, rasters, version, *, limit=BATCH_SIZE, rate=SCAN_RATE, after_id=0, max_rows=None):
    """Walk the marks on recorded forest once. A second run skips what is stored."""
    conn.execute("SELECT set_config('lock_timeout', %s, false), set_config('statement_timeout', %s, false)",
                 (LOCK_TIMEOUT, STATEMENT_TIMEOUT))
    cursor, start = (after_id, FIRST_KEY[1]), time.monotonic()
    scanned = written = reused = 0
    while max_rows is None or scanned < max_rows:
        began = time.monotonic()
        size = limit if max_rows is None else min(limit, max_rows - scanned)
        params = dict(after_id=cursor[0], after_time=cursor[1], limit=size, version=version,
                      footprint_version=FOOTPRINT_VERSION, tree_limit=TREE_LIMIT)

        def step():
            rows = conn.execute(ARCHIVE, params).fetchall()
            return rows, save(conn, rasters, version, rows)

        rows, (added, stored) = patiently(step)
        if not rows:
            break
        cursor = rows[-1]["detection_id"], rows[-1]["observed_at"]
        scanned, written, reused = scanned + len(rows), written + added, reused + stored
        if scanned % 20_000 < len(rows):
            print(f"Read {scanned:,} marks, stored {written:,} ({reused:,} from stored land cover). "
                  f"To go on from here: --after-id {cursor[0] - 1}", flush=True)
        # Rest at least as long as the work took, so that live work keeps half of the time.
        spent = time.monotonic() - began
        time.sleep(max(len(rows) / rate - spent, spent))
    print(f"Read {scanned:,} marks and stored {written:,} crop shares, {reused:,} from stored land cover, "
          f"in {time.monotonic() - start:.0f} s ({version})", flush=True)
    return scanned, written, reused
