"""Batch jobs for shared satellite footprints and tree-cover classification."""

import argparse
import json
import math
import os
import time
from contextlib import ExitStack, contextmanager
from datetime import UTC, date, datetime
from pathlib import Path

import psycopg
import shapely
from psycopg.rows import dict_row

from admin_assignment import admin_available, assign_admin_day
from calibrate_tree_cover import calibrate
from context_raster import ContextRasters
from detection_context import DEFAULT_RATE, LIVE_BATCH_SIZE, backfill, live_batch
from fixed_heat import find_sites
from footprint_raster import SHARE_METHOD, TREE, open_grid, tree_cover_share
from pixel_footprints import (
    FOOTPRINT_VERSION,
    RECTANGLE_METHODS,
    REF_GEOMETRY_VERSION,
    pixel_footprint,
)
from publication_event_inputs import add_event_scope_argument, event_season_start
import crop_share
import place_marks

BOOTSTRAP = """
    WITH batch AS MATERIALIZED (
        SELECT id, observed_at
        FROM detections
        WHERE (id, observed_at) > (SELECT last_id, last_observed_at FROM detection_enrichment_bootstrap)
          AND id <= (SELECT through_id FROM detection_enrichment_bootstrap)
          AND workspace_id IS NULL AND uses_satellite_footprint(source, instrument, product)
        ORDER BY id, observed_at LIMIT %(limit)s
    ), queued AS (
        INSERT INTO detection_enrichment (detection_id, observed_at)
        SELECT id, observed_at FROM batch
        ON CONFLICT DO NOTHING
    )
    UPDATE detection_enrichment_bootstrap progress
    SET last_id = COALESCE(last.id, progress.last_id),
        last_observed_at = COALESCE(last.observed_at, progress.last_observed_at),
        complete = last.id IS NULL
    FROM (VALUES (true)) AS singleton(stub)
    LEFT JOIN LATERAL (SELECT * FROM batch ORDER BY id DESC, observed_at DESC LIMIT 1) last ON true
"""

# Walk the pending index and look up each detection by key. A join against
# detections lets the planner scan every partition for each batch, which grows
# with the table. The LIMIT in the lateral lookups keeps them per row.
FOOTPRINTS = """
    SELECT e.detection_id, e.observed_at, COALESCE(f.native, false) AS native,
           ST_X(d.geom) AS lon, ST_Y(d.geom) AS lat,
           CASE d.source WHEN 'cdse' THEN 'SLSTR'
                         WHEN 'nodd' THEN 'VIIRS' WHEN 'noaa_nodd' THEN 'VIIRS'
                         ELSE upper(d.instrument) END AS instrument,
           d.product, d.scan_m, d.track_m, d.raw->>'scan_azimuth_deg' AS azimuth
    FROM detection_enrichment e
    CROSS JOIN LATERAL (
        SELECT geom, source, instrument, product, scan_m, track_m, raw
        FROM detections d
        WHERE (d.id, d.observed_at) = (e.detection_id, e.observed_at)
        LIMIT 1
    ) d
    LEFT JOIN LATERAL (
        SELECT true AS native FROM lsasaf_footprints f
        WHERE (f.detection_id, f.slot) = (e.detection_id, e.observed_at)
        LIMIT 1
    ) f ON true
    WHERE e.footprint_method IS NULL AND (f.native OR d.source <> 'lsasaf')
    ORDER BY e.detection_id, e.observed_at LIMIT %s
"""

SHARE_VERSION_COLUMNS = (
    "COALESCE(reference_version, '')",
    "COALESCE(share_method_version, '')",
    "COALESCE(threshold_version, '')",
)
SHARES = """
    WITH batch AS MATERIALIZED (
        SELECT *
        FROM detection_enrichment
        WHERE footprint_method IS NOT NULL AND {version_range}
        ORDER BY COALESCE(reference_version, ''), COALESCE(share_method_version, ''),
                 COALESCE(threshold_version, ''), detection_id, observed_at
        LIMIT %s
    )
    SELECT batch.detection_id, batch.observed_at, batch.footprint_method,
           batch.reference_version, batch.share_method_version, batch.tree_cover_share,
           CASE WHEN (batch.reference_version, batch.share_method_version) IS DISTINCT FROM (%s, %s)
                THEN ST_AsBinary(COALESCE(batch.generated_footprint, ST_Multi(f.footprint))) END AS shape
    FROM batch
    LEFT JOIN lsasaf_footprints f ON (f.detection_id, f.slot) = (batch.detection_id, batch.observed_at)
"""

WRITE_FOOTPRINTS = """
    UPDATE detection_enrichment e
    SET generated_footprint = ST_GeomFromWKB(decode(batch.shape, 'hex'), 4326),
        footprint_method = batch.method, footprint_version = batch.version
    FROM jsonb_to_recordset(%s) AS batch(
        detection_id bigint, observed_at timestamptz, shape text, method text, version text
    )
    WHERE (e.detection_id, e.observed_at) = (batch.detection_id, batch.observed_at)
"""

WRITE_SHARES = """
    UPDATE detection_enrichment e
    SET tree_cover_share = batch.share, reference_version = %s, share_method_version = %s,
        in_tree_cover = batch.in_cover, threshold_version = %s
    FROM jsonb_to_recordset(%s) AS batch(
        detection_id bigint, observed_at timestamptz, share double precision, in_cover boolean
    )
    WHERE (e.detection_id, e.observed_at) = (batch.detection_id, batch.observed_at)
"""


def reference_build(path):
    path = Path(path).expanduser().resolve()
    # The reference builder swaps a one-line pointer atomically. Operators can
    # also mount a particular version directory or a root with a current symlink.
    if path.is_dir() and not (path / "manifest.json").is_file():
        path = (path / "current").resolve()
    if path.is_file():
        name = path.read_text().strip()
        if not name or name in (".", "..") or Path(name).name != name:
            raise ValueError("Invalid current reference version")
        path = path.parent / name
    return path


def open_reference(path):
    path = reference_build(path)
    manifest = json.loads((path / "manifest.json").read_text())
    version = manifest["version"]
    if not isinstance(version, str) or not version.strip():
        raise ValueError("Expected a reference build version in manifest.json")
    return version, open_grid(path / TREE)


def bootstrap_batch(conn, limit):
    if conn.execute("SELECT complete FROM detection_enrichment_bootstrap").fetchone()["complete"]:
        return False
    conn.execute(BOOTSTRAP, {"limit": limit})
    return True


def footprint_batch(conn, limit):
    rows = conn.execute(FOOTPRINTS, (limit,)).fetchall()
    updates = []
    for row in rows:
        if row["native"]:
            method, version, shape = "lsasaf-native", REF_GEOMETRY_VERSION, None
        else:
            geometry, method = pixel_footprint(
                row["lon"], row["lat"], row["instrument"], row["product"],
                row["scan_m"], row["track_m"], row["azimuth"],
            )
            version, shape = FOOTPRINT_VERSION, shapely.to_wkb(geometry, hex=True)
        updates.append({"detection_id": row["detection_id"], "observed_at": row["observed_at"].isoformat(),
                        "shape": shape, "method": method, "version": version})
    if updates:
        conn.execute(WRITE_FOOTPRINTS, (json.dumps(updates),))
    return len(updates)


def active_threshold(conn, reference_version):
    return conn.execute("""
        SELECT version, tree_cover_threshold FROM fire_map_thresholds
        JOIN fire_map_threshold_setting USING (version)
        WHERE (reference_version, share_method_version) = (%s, %s)
    """, (reference_version, SHARE_METHOD)).fetchone()


def share_batch(conn, raster, reference_version, threshold, limit, layers=(), crops=None):
    target = (reference_version, SHARE_METHOD, threshold["version"] if threshold else "")
    rows = []
    # Keep the version order while giving the index an equality prefix and a
    # range on the first differing column. A row comparison can walk the
    # whole index when most rows have the current versions.
    for column, comparison in ((0, "<"), (1, "<"), (2, "<"), (2, ">"), (1, ">"), (0, ">")):
        conditions = [f"{key} = %s" for key in SHARE_VERSION_COLUMNS[:column]]
        conditions.append(f"{SHARE_VERSION_COLUMNS[column]} {comparison} %s")
        sql = SHARES.format(version_range=" AND ".join(conditions))
        rows.extend(conn.execute(sql, (*target[:column + 1], limit - len(rows), *target[:2])).fetchall())
        if len(rows) == limit:
            break
    updates = []
    for row in rows:
        share = row["tree_cover_share"]
        if (row["reference_version"], row["share_method_version"]) != target[:2]:
            if row["shape"] is None:
                raise ValueError(f"Detection {row['detection_id']} lost its stored footprint")
            share = tree_cover_share(raster, shapely.from_wkb(row["shape"]),
                                     rectangle=row["footprint_method"] in RECTANGLE_METHODS)
        updates.append({"detection_id": row["detection_id"], "observed_at": row["observed_at"].isoformat(),
                        "share": share,
                        "in_cover": share >= threshold["tree_cover_threshold"] if share is not None and threshold else None})
    # Mark new pixels before their shares make them ready to publish.
    place_marks.mark(conn, layers, rows)
    if crops is not None:
        crop_share.store_new(conn, *crops, [
            row for row, update in zip(rows, updates)
            if row["shape"] is not None and update["share"] is not None and update["share"] < crop_share.TREE_LIMIT])
    if updates:
        conn.execute(WRITE_SHARES, (*target[:2], target[2] or None, json.dumps(updates)))
    return len(updates)


def set_threshold(conn, reference_version, version, threshold):
    with conn.transaction():
        conn.execute("""
            INSERT INTO fire_map_thresholds VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING
        """, (version, reference_version, SHARE_METHOD, threshold))
        stored = conn.execute("SELECT * FROM fire_map_thresholds WHERE version = %s", (version,)).fetchone()
        if (stored["reference_version"], stored["share_method_version"], stored["tree_cover_threshold"]) != (
            reference_version, SHARE_METHOD, threshold
        ):
            raise ValueError("Threshold version already exists with different settings")
        conn.execute("""
            INSERT INTO fire_map_threshold_setting VALUES (true, %s)
            ON CONFLICT (singleton) DO UPDATE SET version = EXCLUDED.version
        """, (version,))


@contextmanager
def job_lock(conn, wait):
    lock = "hashtext('open-fimra:detection-enrichment')"
    if wait:
        conn.execute(f"SELECT pg_advisory_lock({lock})")
    elif not conn.execute(f"SELECT pg_try_advisory_lock({lock}) AS acquired").fetchone()["acquired"]:
        yield False
        return
    try:
        yield True
    finally:
        conn.execute(f"SELECT pg_advisory_unlock({lock})")


def run_batches(batch):
    start = time.monotonic()
    total = 0
    while count := batch():
        total += count
        if total % (10 * 1000) < count:
            print(f"Processed {total:,} detections", flush=True)
    elapsed = time.monotonic() - start
    print(f"Processed {total:,} detections in {elapsed:.2f} s ({total / elapsed:,.0f} detections/s)", flush=True)


def run_once(conn, args):
    if args.command == "admin":
        if not admin_available(conn, args.admin_version):
            raise ValueError("Set FIMRA_ADMIN_SOURCE_VERSION to a loaded administrative version")
        def batch():
            while (count := assign_admin_day(conn, args.admin_version)) is not None:
                if count:
                    return count
            return 0
        run_batches(batch)
        return
    if args.command == "footprints":
        while bootstrap_batch(conn, args.batch_size):
            pass
        run_batches(lambda: footprint_batch(conn, args.batch_size))
        return
    version, raster = open_reference(args.reference_dir)
    with raster:
        if args.command == "shares":
            threshold, layers = active_threshold(conn, version), place_marks.open_layers()
            with ExitStack() as resources:
                context = (resources.enter_context(ContextRasters(args.reference_dir, args.context_version))
                           if args.context_version else None)
                crops = crop_share.live_source(conn, context, args.context_version)
                run_batches(lambda: share_batch(conn, raster, version, threshold, args.batch_size, layers, crops))
        elif args.command == "set-threshold":
            set_threshold(conn, version, args.version, args.threshold)
            print(f"Activated threshold {args.version} at {args.threshold:g}% for {version}")
        elif args.command == "calibrate":
            with conn.transaction():
                conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                calibrate(conn, raster, version, args)
        elif args.command == "fixed-heat":
            with conn.transaction():
                conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                count = find_sites(conn, version, args.start, args.until, args.off_season_months, args.max_tree_cover)
            print(f"{count:,} active fixed-heat candidates")


def watch(conn, args):
    with ExitStack() as resources:
        context = (resources.enter_context(ContextRasters(args.reference_dir, args.context_version))
                   if args.context_version else None)
        watch_batches(conn, args, context, crop_share.live_source(conn, context, args.context_version))


def watch_batches(conn, args, context, crops=None):
    current_path, raster = None, None
    layers = place_marks.open_layers()
    next_context_batch = 0
    try:
        while True:
            idle_delay = 30
            # Yield the lock between batches so operators can run calibration.
            with job_lock(conn, wait=False) as acquired:
                if acquired:
                    path = reference_build(args.reference_dir)
                    if current_path != path:
                        if raster is not None:
                            raster.Close()
                            raster = None
                        current, raster = open_reference(path)
                        current_path = path
                    bootstrap = bootstrap_batch(conn, args.batch_size)
                    footprints = footprint_batch(conn, args.batch_size)
                    admin = (assign_admin_day(conn, args.admin_version)
                             if admin_available(conn, args.admin_version) else None)
                    threshold = active_threshold(conn, current)
                    shares = share_batch(conn, raster, current, threshold, args.batch_size, layers, crops)
                    contextualized = 0
                    if context is not None and time.monotonic() >= next_context_batch:
                        started = time.monotonic()
                        contextualized = live_batch(conn, context, args.context_version, min(args.batch_size, LIVE_BATCH_SIZE))
                        next_context_batch = started + contextualized / args.context_rate
                    if contextualized:
                        print(f"Processed {contextualized:,} live footprint contexts ({args.context_version})", flush=True)
                    if bootstrap or footprints or shares or admin is not None:
                        if bootstrap or footprints or shares or admin:
                            print(f"Enriched {footprints:,} footprints and {shares:,} shares ({current}), "
                                  f"{admin or 0:,} administrative assignments", flush=True)
                        continue
                    if contextualized or next_context_batch > time.monotonic():
                        idle_delay = max(0, next_context_batch - time.monotonic())
            if idle_delay:
                time.sleep(idle_delay)
    finally:
        if raster is not None:
            raster.Close()


def bounded_int(minimum, maximum):
    def parse(value):
        try:
            number = int(value)
        except ValueError as error:
            raise argparse.ArgumentTypeError("expected an integer") from error
        if not minimum <= number <= maximum:
            raise argparse.ArgumentTypeError(f"expected an integer from {minimum} to {maximum}")
        return number
    return parse


def percent(value):
    try:
        number = float(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("expected a percentage") from error
    if not math.isfinite(number) or not 0 <= number <= 100:
        raise argparse.ArgumentTypeError("expected a percentage from 0 to 100")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch-size", type=bounded_int(1, 5000), default=1000)
    parser.add_argument("--reference-dir", default=os.environ.get("FIMRA_REFERENCE_DIR"))
    parser.add_argument("--context-rate", type=bounded_int(1, 1000),
                        default=os.environ.get("FIMRA_CONTEXT_RATE", str(DEFAULT_RATE)),
                        help="cap footprint context work in rows per second")
    parser.set_defaults(admin_version=os.environ.get("FIMRA_ADMIN_SOURCE_VERSION"))
    parser.set_defaults(context_version=os.environ.get("FIMRA_CONTEXT_REFERENCE_VERSION"))
    commands = parser.add_subparsers(required=True, dest="command")
    commands.add_parser("footprints", help="store new and historical satellite footprints")
    commands.add_parser("shares", help="update tree-cover shares and classifications for the current versions")
    commands.add_parser("admin", help="assign new and historical hotspots for the pinned administrative version")
    context = commands.add_parser("context", help="backfill the pinned footprint context reference")
    context.add_argument("--refresh-fixed-heat", action="store_true", help="also refresh distances for changed reviews")
    context.add_argument("--max-rows", type=bounded_int(1, 100_000_000), help="scan at most this many footprints")
    add_event_scope_argument(context)
    commands.add_parser("watch", help="process new detections and changes to reference or threshold versions")
    report = commands.add_parser("calibrate", help="report FIRMS standard-processing threshold candidates")
    fixed = commands.add_parser("fixed-heat", help="refresh persistent low-tree-cover candidates")
    marks = commands.add_parser("place-marks", help="mark past detections on recorded forest and at places that are hot all year")
    marks.add_argument("--pause-seconds", type=float, default=2, help="wait between days")
    crop = commands.add_parser("crop-share", help="store the cropland part of past pixels for the farmland rule")
    crop.add_argument("--after-id", default=0, type=bounded_int(0, 2**63 - 1), help="go on after this detection")
    crop.add_argument("--max-rows", type=bounded_int(1, 100_000_000), help="read at most this many marks")
    crop.add_argument("--rate", default=crop_share.SCAN_RATE, type=bounded_int(1, 100_000),
                      help="read at most this many marks per second")
    for command in (report, fixed, marks):
        command.add_argument("--from", dest="start", required=True, type=date.fromisoformat)
        command.add_argument("--until", required=True, type=date.fromisoformat, help="exclusive UTC date")
    report.add_argument("--output-dir", required=True, type=Path)
    report.add_argument("--sample-size", default=5000, type=bounded_int(1, 50_000))
    fixed.add_argument("--off-season-months", nargs="+", default=[7, 8, 9, 10, 11, 12], type=bounded_int(1, 12))
    fixed.add_argument("--max-tree-cover", default=10, type=percent)
    setting = commands.add_parser("set-threshold", help="activate an immutable, named threshold for this reference")
    setting.add_argument("--version", required=True)
    setting.add_argument("--threshold", required=True, type=percent)
    args = parser.parse_args()
    if args.command not in ("footprints", "admin", "place-marks") and not args.reference_dir:
        parser.error("set FIMRA_REFERENCE_DIR or pass --reference-dir")
    if args.command in ("context", "crop-share") and not args.context_version:
        parser.error("set FIMRA_CONTEXT_REFERENCE_VERSION")
    if args.command in ("calibrate", "fixed-heat", "place-marks") and args.start >= args.until:
        parser.error("--until must be after --from")
    if args.command == "fixed-heat" and ((args.until - args.start).days < 330 or len(set(args.off_season_months)) < 3):
        parser.error("fixed-heat needs at least 330 days of coverage and three off-season months")
    if args.command == "place-marks" and not (os.environ.get("FIMRA_RECORDED_FOREST") or os.environ.get("FIMRA_STEADY_PLACES")):
        parser.error("set FIMRA_RECORDED_FOREST or FIMRA_STEADY_PLACES")
    if args.command == "set-threshold" and (not args.version.strip() or not args.threshold):
        parser.error("use a nonempty threshold version and a threshold greater than 0")
    try:
        with psycopg.connect(os.environ.get("FIMRA_DATABASE_URL", ""), autocommit=True,
                             options="-c TimeZone=UTC", row_factory=dict_row, connect_timeout=5) as conn:
            if args.command == "watch":
                watch(conn, args)
            elif args.command == "context":
                with ContextRasters(args.reference_dir, args.context_version) as rasters:
                    backfill(conn, rasters, args.context_version, args.batch_size, args.context_rate,
                             refresh_fixed_heat=args.refresh_fixed_heat, max_rows=args.max_rows,
                             season_start=event_season_start(datetime.now(UTC), args.event_scope))
            elif args.command == "crop-share":
                # No lock: it writes only the shares that are missing, in short statements.
                with ContextRasters(args.reference_dir, args.context_version) as rasters:
                    crop_share.backfill(conn, rasters, args.context_version, rate=args.rate,
                                        after_id=args.after_id, max_rows=args.max_rows)
            elif args.command == "place-marks":
                # Take the lock one day at a time, so new detections keep moving.
                place_marks.backfill(conn, place_marks.open_layers(), args.start, args.until,
                                     args.pause_seconds, job_lock)
            else:
                with job_lock(conn, wait=True):
                    run_once(conn, args)
    except (ValueError, OSError, RuntimeError, psycopg.Error) as error:
        parser.exit(1, f"Detection enrichment: {error}\n")


if __name__ == "__main__":
    main()
