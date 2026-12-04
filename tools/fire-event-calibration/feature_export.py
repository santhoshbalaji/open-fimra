"""Export bounded slices of the installation observation archive."""

import hashlib
import math
import shutil
import sys
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from itertools import groupby
from pathlib import Path

import psycopg
import pyarrow as pa
import pyarrow.parquet as pq
from psycopg.rows import dict_row
from shapely import Point, from_wkb

from parameters import FORMAT_VERSION, REPO, canonical, config_for, digest, read_json, source_hash, write_json

sys.path.insert(0, str(REPO / "services/geo-worker"))
from publication_rows import SOURCES, representative_rank, satellite_name, settings

# The keyset walks UTC day ranges on the partitioned input. Limit roots before
# expanding aliases. Follow each alias by its full partitioned detection key.
PAGE = """
WITH roots AS MATERIALIZED (
    SELECT d.id, d.observed_at
    FROM detections d
    WHERE d.observed_at >= %(start)s AND d.observed_at < %(end)s
      AND d.observed_at >= %(after_time)s
      AND (d.observed_at, d.id) > (%(after_time)s, %(after_id)s)
      AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s)
      AND d.ingested_at <= %(cutoff)s
      AND d.id <= %(high_id)s AND NOT d.xmin::text = ANY(%(in_flight)s)
      AND NOT EXISTS (
          SELECT FROM detection_links l
          JOIN LATERAL (
              SELECT 1 FROM detections p
              WHERE (p.id, p.observed_at) = (l.primary_id, l.primary_observed_at)
                AND p.ingested_at <= %(cutoff)s AND p.id <= %(high_id)s
                AND NOT p.xmin::text = ANY(%(in_flight)s)
                AND p.workspace_id IS NULL AND p.source = ANY(%(sources)s)
              LIMIT 1
          ) primary_detection ON true
          WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at)
            AND l.linked_at <= %(cutoff)s AND NOT l.xmin::text = ANY(%(in_flight)s)
          OFFSET 0
      )
    ORDER BY d.observed_at, d.id
    LIMIT %(page_size)s
), members AS (
    SELECT r.id root_id, r.observed_at root_time, r.id, r.observed_at FROM roots r
    UNION ALL
    SELECT r.id, r.observed_at, l.detection_id, l.observed_at
    FROM roots r
    JOIN LATERAL (
        SELECT l.detection_id, l.observed_at FROM detection_links l
        WHERE (l.primary_id, l.primary_observed_at) = (r.id, r.observed_at)
          AND l.linked_at <= %(cutoff)s AND NOT l.xmin::text = ANY(%(in_flight)s)
        OFFSET 0
    ) l ON true
)
SELECT m.root_id, m.root_time, d.id, d.observed_at, d.source, d.source_key, d.product, d.satellite,
       d.instrument, d.frp_mw, d.confidence, d.scan_m, d.track_m, d.ingested_at,
       COALESCE(d.raw->>'granule_id', d.raw->>'granule') AS granule,
       COALESCE(d.raw->>'published_at', d.raw->>'object_last_modified') AS provider_time,
       ST_X(d.geom) AS longitude, ST_Y(d.geom) AS latitude,
       ST_AsBinary(COALESCE(e.generated_footprint, ST_Multi(f.footprint)), 'NDR') AS footprint,
       e.footprint_method, e.footprint_version,
       CASE WHEN (e.reference_version, e.share_method_version) = (%(reference_version)s, %(share_method_version)s)
            THEN e.tree_cover_share END AS tree_cover_share,
       CASE WHEN (e.threshold_version, e.reference_version, e.share_method_version)
                 = (%(version)s, %(reference_version)s, %(share_method_version)s)
            THEN e.in_tree_cover END AS in_tree_cover,
       CASE WHEN %(fixed)s THEN fixed_heat_cell(d.geom) END AS heat_cell,
       a.state_lgd_code, a.district_lgd_code
FROM members m
JOIN LATERAL (
    SELECT d.* FROM detections d
    WHERE (d.id, d.observed_at) = (m.id, m.observed_at)
      AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s) AND d.ingested_at <= %(cutoff)s
      AND d.id <= %(high_id)s AND NOT d.xmin::text = ANY(%(in_flight)s)
    LIMIT 1
) d ON true
LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (m.id, m.observed_at)
LEFT JOIN lsasaf_footprints f ON d.source = 'lsasaf' AND (f.detection_id, f.slot) = (m.id, m.observed_at)
LEFT JOIN fire_map_admin_assignments a ON (a.detection_id, a.observed_at, a.source_version)
    = (m.root_id, m.root_time, %(admin)s)
ORDER BY m.root_time, m.root_id, m.id
"""

TIMESTAMP = pa.timestamp("us", tz="UTC")
SCHEMA = pa.schema([
    ("key", pa.string()), ("representative_key", pa.string()),
    ("anchor_at", TIMESTAMP), ("observed_at", TIMESTAMP), ("delivered_at", TIMESTAMP),
    ("initial_delivery_at", TIMESTAMP), ("ingested_at", TIMESTAMP),
    ("source", pa.string()), ("product", pa.string()),
    ("satellite", pa.string()), ("instrument", pa.string()),
    ("pass_key", pa.string()), ("pass_method", pa.string()), ("pass_end_at", TIMESTAMP),
    ("longitude", pa.float64()), ("latitude", pa.float64()), ("footprint", pa.binary()),
    ("footprint_method", pa.string()), ("footprint_version", pa.string()),
    ("frp_mw", pa.float64()), ("confidence", pa.string()), ("scan_m", pa.float64()), ("track_m", pa.float64()),
    ("tree_cover_share", pa.float64()), ("fixed_heat", pa.bool_()),
    ("state_lgd_code", pa.int32()), ("district_lgd_code", pa.int32()),
])


def day_start(day):
    return datetime.combine(day, datetime.min.time(), UTC)


def transaction(db):
    db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    db.execute("SET LOCAL TIME ZONE 'UTC'")
    db.execute("SET LOCAL work_mem = '16MB'")
    db.execute("SET LOCAL max_parallel_workers_per_gather = 0")
    db.execute("SET LOCAL statement_timeout = '2min'")
    db.execute("SET LOCAL lock_timeout = '5s'")


def snapshot_settings(db, tracking_version, admin):
    threshold, sites = settings(db)
    parameters = db.execute(
        "SELECT parameters FROM fire_tracking_parameters WHERE version = %s", (tracking_version,)
    ).fetchone()
    if not parameters:
        raise ValueError("The pinned FIMRA_FIRE_TRACKING_VERSION is missing from the registry")
    if admin and not db.execute(
        "SELECT 1 FROM fire_map_admin_versions WHERE source_version = %s AND ready", (admin,)
    ).fetchone():
        raise ValueError("The pinned FIMRA_ADMIN_SOURCE_VERSION is missing or unready")
    return {
        "threshold": threshold, "parameters": config_for(tracking_version, parameters["parameters"]),
        "admin_version": admin, "fixed_heat_sha256": digest(sites), "sources": list(SOURCES),
    }, set(sites)


def revisions(db, day, admin):
    publish = db.execute("""
        SELECT relation, revision::text FROM fire_map_publish_days WHERE day = %s ORDER BY relation
    """, (day,)).fetchall()
    admin_revision = db.execute("""
        SELECT assignment_revision::text, input_revisions FROM fire_map_admin_days
        WHERE day = %s AND source_version = %s
    """, (day, admin)).fetchone()
    return {"publication": publish, "admin": admin_revision}


def observation_key(row):
    return digest([row["source"], row["source_key"], row["observed_at"]])


def delivery(row):
    if row["provider_time"]:
        try:
            when = datetime.fromisoformat(row["provider_time"])
            if when.tzinfo is not None:
                return max(when, row["observed_at"])
        except ValueError:
            pass
    return max(row["ingested_at"], row["observed_at"])


class Inventory:
    """Use a unique, fresh pass window containing the canonical observation."""

    def __init__(self, records):
        self.by_day = defaultdict(list)
        for record in records:
            start = datetime.fromisoformat(record["pass_start"])
            end = datetime.fromisoformat(record["pass_end"])
            bounds = from_wkb(bytes.fromhex(record["bounds"]))
            day = start.date()
            while day <= end.date():
                self.by_day[(day, record["satellite"], record["instrument"])].append((record["id"], start, end, bounds))
                day += timedelta(days=1)

    def match(self, satellite, instrument, instant, longitude, latitude):
        hits = []
        for key, start, end, bounds in self.by_day.get((instant.date(), satellite, instrument), ()):
            if start <= instant < end and bounds.covers(Point(longitude, latitude)):
                hits.append((key, end))
                if len(hits) == 2:
                    return None
        return hits[0] if hits else None


def pass_inventory(db, root, start, end):
    path = root / "pass-inventory.json"
    limits = {"start": start.isoformat(), "end": end.isoformat()}
    if path.exists():
        snapshot = read_json(path)
        if any(snapshot[key] != value for key, value in limits.items()):
            raise ValueError("The pinned pass inventory uses a different UTC export range")
    else:
        if (root / "export.json").exists():
            raise ValueError("Start a new export directory to include pass inventory")
        rows = db.execute("""
            SELECT id, satellite, instrument, pass_start, pass_end, ST_AsBinary(bounds, 'NDR') AS bounds,
                   element_digest, model
            FROM fire_passes
            WHERE in_region AND confidence = 'fresh'
              AND tstzrange(pass_start, pass_end, '[)') && tstzrange(%s, %s, '[)')
            ORDER BY id
        """, (day_start(start), day_start(end)))
        records = [dict(row, pass_start=row["pass_start"].isoformat(), pass_end=row["pass_end"].isoformat(),
                        bounds=row["bounds"].hex()) for row in rows]
        snapshot = dict(limits, records=records)
        write_json(path, snapshot)
    return Inventory(snapshot["records"]), digest(snapshot)


def feature(root, members, fixed, inventory=None):
    best = min(members, key=lambda row: (row["footprint"] is None, *representative_rank(row)))
    pass_record = min(members, key=lambda row: (not bool(row["granule"]), row["id"]))
    satellite = satellite_name((best["satellite"] or "Unknown").strip())
    instrument = (best["instrument"] or best["product"].split("_", 1)[0]).upper()
    granule = pass_record["granule"]
    instant = root["observed_at"].astimezone(UTC)
    pass_time = instant.replace(minute=instant.minute // 15 * 15, second=0, microsecond=0)
    pass_method = "granule" if granule else "time"
    pass_key = f"{satellite}|{instrument}|{pass_method}|{granule or pass_time.isoformat()}"
    matched = inventory.match(satellite, instrument, instant, root["longitude"], root["latitude"]) if inventory else None
    pass_end = None
    if matched:
        pass_key, pass_end = matched
        pass_method = "inventory"
    row = {name: best[name] for name in SCHEMA.names if name in best}
    for name in ("scan_m", "track_m", "frp_mw"):
        if row[name] is not None and not math.isfinite(row[name]):
            row[name] = None
    row.update(
        key=observation_key(root), representative_key=observation_key(best),
        anchor_at=instant, delivered_at=delivery(best), initial_delivery_at=min(map(delivery, members)),
        satellite=satellite, instrument=instrument, pass_method=pass_method,
        pass_key=pass_key, pass_end_at=pass_end,
        fixed_heat=any(tuple(member["heat_cell"] or ()) in fixed for member in members),
    )
    return row


def pages(db, day, cutoff, mark, sources, threshold, fixed, admin, size, inventory):
    start = day_start(day)
    end = start + timedelta(days=1)
    params = dict(threshold, start=start, end=end, cutoff=cutoff, admin=admin, sources=sources,
                  fixed=bool(fixed), page_size=size, **mark)
    after = (start, 0)
    while True:
        params["after_time"], params["after_id"] = after
        page = []
        with db.cursor("calibration_export_page") as cursor:
            cursor.itersize = min(size, 1024)
            cursor.execute(PAGE, params)
            for after, rows in groupby(cursor, key=lambda item: (item["root_time"], item["root_id"])):
                members = list(rows)
                root = next(row for row in members if (row["observed_at"], row["id"]) == after)
                page.append(feature(root, members, fixed, inventory))
        if not page:
            break
        yield page
        if len(page) < size:
            break


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def export_day(db, stage, day, metadata, cutoff, settings_now, fixed, page_size, inventory=None):
    config = metadata["configuration"]
    if settings_now != config:
        raise ValueError("Pinned export settings changed. Start a new export directory.")
    hasher = hashlib.sha256()
    files = []
    count = 0
    for number, page in enumerate(
        pages(db, day, cutoff, metadata["visibility"], config["sources"], config["threshold"], fixed,
              config["admin_version"], page_size, inventory)
    ):
        tiles = defaultdict(list)
        for row in page:
            hasher.update(canonical(row) + b"\n")
            tile = math.floor(row["longitude"] / 2), math.floor(row["latitude"] / 2)
            tiles[tile].append(row)
        count += len(page)
        for (x, y), rows in sorted(tiles.items()):
            path = stage / f"tile={x}_{y}" / f"part-{number:06d}.parquet"
            path.parent.mkdir(exist_ok=True)
            pq.write_table(pa.Table.from_pylist(rows, schema=SCHEMA), path, compression="zstd")
            files.append({"path": path.relative_to(stage).as_posix(), "sha256": file_hash(path)})
    return {
        "day": day.isoformat(), "rows": count, "sha256": hasher.hexdigest(), "files": files,
        "revisions": revisions(db, day, config["admin_version"]),
    }


def export_features(url, root, start, end, version, admin, page_size, before=None, *, inventory=False):
    manifest = root / "manifest.json"
    with psycopg.connect(url, row_factory=dict_row, autocommit=True, application_name="fimra-calibration",
                         connect_timeout=10) as db:
        header = root / "export.json"
        with db.transaction():
            transaction(db)
            now = db.execute("SELECT transaction_timestamp() AS cutoff").fetchone()["cutoff"]
            config, _ = snapshot_settings(db, version, admin)
            matcher, inventory_hash = pass_inventory(db, root, start, end) if inventory else (None, None)
            if not header.exists():
                # A writer can start before the timestamp cutoff and commit
                # after export starts. Exclude already-assigned, in-flight XIDs
                # and newly allocated observation IDs in subsequent day reads.
                visibility = db.execute("""
                    SELECT coalesce(max(id), 0) AS high_id,
                           ARRAY(SELECT mod(x::text::numeric, 4294967296)::text
                                 FROM pg_snapshot_xip(pg_current_snapshot()) x) AS in_flight
                    FROM detections
                """).fetchone()
        identity = {"format": FORMAT_VERSION, "start": start.isoformat(), "end": end.isoformat(),
                    "configuration": config, "page_size": page_size,
                    "code_sha256": source_hash(Path(__file__), Path(__file__).with_name("parameters.py"),
                                               REPO / "services/geo-worker/publication_rows.py"),
                    "database_sha256": digest([db.info.host, db.info.port, db.info.dbname]),
                    "requested_watermark": before.isoformat() if before else None,
                    "pass_inventory_sha256": inventory_hash}
        if header.exists():
            metadata = read_json(header)
            if {key: metadata.get(key) for key in identity} != identity:
                raise ValueError("Resume with the same dates, export settings, page size and watermark")
            cutoff = datetime.fromisoformat(metadata["input_watermark"])
        else:
            if any(root.glob("day=*")):
                raise ValueError("The export directory contains partitions without their run settings")
            cutoff = before or now
            if cutoff > now:
                raise ValueError("The input watermark cannot be in the future")
            metadata = dict(identity, input_watermark=cutoff.isoformat(), visibility=visibility)
            write_json(header, metadata)

        days = []
        for offset in range((end - start).days):
            day = start + timedelta(days=offset)
            path = root / f"day={day}"
            if not path.exists():
                stage = root / ".day.partial"
                if stage.exists():
                    shutil.rmtree(stage)
                stage.mkdir()
                with db.transaction():
                    transaction(db)
                    settings_now, fixed = snapshot_settings(db, version, admin)
                    checkpoint = export_day(db, stage, day, metadata, cutoff, settings_now, fixed, page_size, matcher)
                write_json(stage / "day.json", checkpoint)
                stage.rename(path)
            days.append(read_json(path / "day.json"))
        result = dict(metadata, days=days, content_sha256=digest([
            (item["day"], item["rows"], item["sha256"]) for item in days
        ]))
        write_json(manifest, result)
        return result
