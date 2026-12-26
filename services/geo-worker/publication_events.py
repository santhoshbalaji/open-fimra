"""Build the static Fire Map event catalogue from committed ledger revisions."""

import base64
import gzip
import hashlib
import json
import logging
import re
import tempfile
from collections import defaultdict
from datetime import datetime, timedelta
from itertools import chain, islice
from pathlib import Path

import numpy as np
from pyproj import Transformer
from shapely import MultiPolygon, STRtree, box, from_wkb, get_parts, intersects_xy, normalize, orient_polygons, set_precision, transform
from shapely.geometry import mapping

from detection_context import FixedHeatCatalog
from fire_pass_evidence import BESIDE_TEXT, no_data_wording, not_seen_wording, sky_wording
from publication_dossier import (
    INSTRUMENTS, MAX_HISTORY, MAX_PASSES, PASS_BYTES, SUMMARY_BYTES, count as integer, distance_band,
    label, number, products_detail, read_context,
)
from publication_event_inputs import (
    CANDIDATE_ROWS, DEFAULT_EVENT_SCOPE, DEPENDENT_ALIASES, LARGE_ROWS, MERGE_TARGETS,
    REBUILD_IDS, REBUILD_RECENT, RECENT_ROWS, RENDER_SUMMARIES, SCOPE_ROWS, TOKEN_ROWS,
    batches, event_season_start, read_changes,
)
from publication_files import digest, read_json, sha256, sync, sync_batch
from publication_imagery import IMAGERY_POLICY_VERSION, imagery_snapshots
from publication_objects import ObjectStore, object_path
from publication_rights import (CLOUD_MASK_SOURCE, ERA5_LAND_SOURCE, GFS_SOURCE, GHSL_SOURCE, GIBS_SOURCE,
                                era5_land_credit, event_credits)
from publication_rows import POINT_SOURCES, compact, utc_text
from tracking_geometry import PROJECTION, inverse

SCHEMA = 1
DETAIL_VERSION = 1
ASSOCIATION_VERSION = 1
PRECISION = 5
OUTLINE_BYTES = 35_000
SHARD_GZIP_BYTES = 7_000
HOME_BYTES = 6_000
LISTING_BYTES = 24_000
DEFAULT_EVENTS_PER_CYCLE = 20_000
MIN_REBUILD_PAGE = 256
TIERS = ("sighting", "tracked", "large")
HEAT = "persistent_stationary_heat"
# The public name of the rule for large fires in publication_large_fires.py.
LARGE_RULE = "fsi-3-viirs-one-pass"
LARGE_HOTSPOTS = 3
ID = re.compile(r"IN-[0-9]{4}-[A-Z2-7]{26}")
HASH = re.compile(r"[0-9a-f]{64}")
GRID_TO_WGS84 = Transformer.from_crs(6933, 4326, always_xy=True)
GRID_FROM_WGS84 = Transformer.from_crs(4326, 6933, always_xy=True)

def json_bytes(value):
    return (compact(value) + "\n").encode()


def event_prefix(event_id):
    if not ID.fullmatch(event_id):
        raise ValueError("Invalid event ID in the ledger")
    return base64.b32decode(event_id[8:] + "======").hex()


def eligible(summary):
    count, trees = summary.get("viirs_count"), summary.get("tree_cover_count")
    return (summary.get("lineage_state") == "current" and summary.get("tier") in TIERS
            and summary.get("stationary_heat") is False and type(count) is int and type(trees) is int
            and 0 < count and 0 <= trees <= count and trees * 2 >= count)


def publishable(summary):
    if summary.get("tier") == HEAT and summary.get("stationary_heat") is True:
        return eligible({**summary, "tier": "tracked", "stationary_heat": False})
    return eligible(summary)


def in_page_scope(summary, season_start):
    if season_start is None or summary.get("tier") == "large":
        return True
    seen = summary.get("last_seen")
    if not isinstance(seen, str):
        return False
    try:
        stamp = datetime.fromisoformat(seen)
    except ValueError:
        return False
    return stamp.tzinfo is not None and stamp >= season_start


def public_tier(tier, large):
    """Name the size of a fire by the public rule. A tier of the ledger that is large by its older rule alone is tracked."""
    if tier not in TIERS:
        return tier
    return "large" if large else "tracked" if tier == "large" else tier


def mark_steady(core, shape, steady):
    """List a fire as steady heat when it lies mostly on a place that is hot all year."""
    if steady and core["tier"] in TIERS and steady.holds(shape):
        core["tier"] = HEAT
        return True
    return False


def scope_rows(db, ids, season_start):
    return {row["event_id"]: row for batch in batches(sorted(ids))
            for row in db.execute(SCOPE_ROWS, (season_start, batch))}


def text(value):
    return value if isinstance(value, str) and len(value) <= 140 else None


def public_status(status):
    key, count = status["key"], integer(status["count"])
    if key == "fireEvent.seenLastPass" and count == 0:
        return {"key": key, "count": 0, "text": "Seen in the last pass"}
    if key == "fireEvent.hotspotsBeside" and count == 0:
        return {"key": key, "count": 0, "text": BESIDE_TEXT}
    if count:
        for wording in (not_seen_wording(count), no_data_wording(count),
                        sky_wording(count, "clear"), sky_wording(count, "cloudy")):
            if key == wording.key:
                return {"key": key, "count": count, "text": wording.text}
    raise ValueError("Invalid event status in the ledger")


def event_core(row):
    summary = row["summary"]
    counts = summary["pass_count_by_sensor"]
    frp = summary["frp_by_sensor"]
    return {
        "schema_version": SCHEMA, "id": row["event_id"], "kind": "event",
        "revision": row["revision"], "revision_reason": row["reason"],
        "tracking_version": row["parameter_version"], "tier": summary["tier"],
        "status": public_status(summary["status"]),
        **{key: utc_text(datetime.fromisoformat(summary[key])) for key in ("first_seen", "last_seen")},
        "viirs_count": summary["viirs_count"], "tree_cover_count": summary["tree_cover_count"],
        "tree_cover_share": round(summary["tree_cover_count"] / summary["viirs_count"], 6),
        "pass_count_by_sensor": {key: integer(counts[key]) for key in INSTRUMENTS if key in counts},
        "frp_by_sensor": {
            key: [{
                "satellite": label(series["satellite"]), "source": series["source"], "product": label(series["product"]),
                "count": integer(series["count"]),
                **{field: number(series[field]) for field in ("min", "max", "mean", "peak_pass_mw")},
            } for series in frp[key][:12] if series["source"] in POINT_SOURCES]
            for key in INSTRUMENTS if key in frp
        },
        **{key: text(summary.get(key)) for key in ("state_name", "district_name")},
        **{key: integer(summary.get(key)) for key in ("state_lgd_code", "district_lgd_code")},
    }


def polygon_parts(shape):
    if shape.geom_type == "Polygon" and not shape.is_empty:
        yield shape
    elif shape.geom_type in {"MultiPolygon", "GeometryCollection"}:
        for part in get_parts(shape):
            yield from polygon_parts(part)


def scoped_footprint(wkb, mask, fixed):
    shape = from_wkb(wkb)
    if len(fixed.query(shape, predicate="intersects")):
        return None
    if not mask.covers(shape):
        shape = MultiPolygon(list(polygon_parts(shape.intersection(mask))))
    return None if shape.is_empty else shape


def outline(shape, limit=OUTLINE_BYTES):
    metric = transform(shape, PROJECTION.transform, interleaved=False)
    for metres in (25, 75, 200, 500):
        simplified = transform(metric.simplify(metres, preserve_topology=True), inverse, interleaved=False)
        geometry = set_precision(simplified, 10 ** -PRECISION)
        if geometry.is_empty:
            geometry = set_precision(shape, 10 ** -PRECISION)
        if geometry.is_empty:
            return None, False

        def encode(area):
            rounded = transform(orient_polygons(normalize(area)), lambda xy: np.round(xy, PRECISION))
            return json_bytes(mapping(rounded))

        data = encode(geometry)
        if len(data) <= limit:
            return data, False

    # Simplification preserves disjoint polygons. If their number alone
    # exceeds the limit, keep the largest observed pieces with a partial flag.
    parts = sorted(polygon_parts(geometry), key=lambda part: (-part.area, part.bounds))
    while len(parts) > 1:
        parts = parts[: len(parts) // 2]
        data = encode(MultiPolygon(parts))
        if len(data) <= limit:
            return data, True
    return None, False


def listing(rows, cap, limit):
    items = []
    used = len(json_bytes({"schema_version": SCHEMA, "items": items, "truncated": False}))
    for row in rows:
        size = len(compact(row).encode()) + 1
        if used + size > limit or len(items) == cap:
            return json_bytes({"schema_version": SCHEMA, "items": items, "truncated": True})
        items.append(row)
        used += size
    return json_bytes({"schema_version": SCHEMA, "items": items, "truncated": False})


def directory_row(summary):
    if summary["tier"] not in {"tracked", "large"}:
        return None
    return {key: summary.get(key) for key in (
        "id", "tier", "state_name", "district_name", "first_seen", "last_seen", "viirs_count",
    )}


def directory_listing(current, versions, season_start, large=None):
    rows = []
    for event_id, entry in current.items():
        if len(entry) < 8:
            # Backfill unchanged dossiers once using the exact published revision.
            summary = read_json(versions / entry[1] / "events" / event_id / "summary.json")
            entry = [*entry, *([None] if len(entry) == 6 else []), directory_row(summary)]
            current[event_id] = entry
        # By the public rule, most large fires of past seasons have no page. The months list them all.
        if entry[7] is not None and in_page_scope(entry[7] if large is None else {**entry[7], "tier": None}, season_start):
            rows.append({**entry[7], "location": entry[2]})
    return json_bytes({"schema_version": SCHEMA, "items": sorted(rows, key=lambda row: row["id"])})


def prefix_rows(entries):
    prefixes = defaultdict(list)
    for event_id, key in entries.items():
        token = event_prefix(event_id)
        prefixes[token[:2]].append((token, event_id, key))
    for byte in range(256):
        prefix = f"{byte:02x}"
        yield prefix, sorted(prefixes.get(prefix, ()), key=lambda row: row[1])


def shard_payload(rows, weather, reports=None):
    shard = {"ids": {event_id: key for _, event_id, key in rows}}
    with_weather = [event_id for event_id in shard["ids"] if event_id in weather]
    if with_weather:
        shard["weather"] = with_weather
    if reports:
        with_reports = {event_id: reports[event_id] for event_id in shard["ids"] if event_id in reports}
        if with_reports:
            shard["ground_reports"] = with_reports
    return json_bytes(shard)


def split_rows(prefix, rows):
    branches = defaultdict(list)
    for token, event_id, key in rows:
        branches[token[:len(prefix) + 2]].append((token, event_id, key))
    return sorted(branches.items())


def id_shards(entries, weather=()):
    """Render the legacy index format for compatibility fixtures."""
    def write(prefix, rows):
        data = shard_payload(rows, weather)
        if len(gzip.compress(data, compresslevel=5, mtime=0)) <= SHARD_GZIP_BYTES:
            yield f"id/{prefix}.json", data
        else:
            yield f"id/{prefix}.json", json_bytes({"split": True})
            for child, group in split_rows(prefix, rows):
                yield from write(child, group)

    for prefix, rows in prefix_rows(entries):
        yield from write(prefix, rows)


def write_event_index(store, entries, weather, previous, reports=None):
    def write(prefix, rows, data, paths):
        if len(prefix) < 32 and len(gzip.compress(data, compresslevel=5, mtime=0)) > SHARD_GZIP_BYTES:
            children = {child[-2:]: write(child, group, shard_payload(group, weather, reports), paths)
                        for child, group in split_rows(prefix, rows)}
            data = json_bytes({"prefixes": children})
        elif reports:
            paths.update(reports[event_id] for _, event_id, _ in rows if event_id in reports)
        path = store.bytes("id.json", data)["path"]
        paths.add(path)
        return path

    branches = {}
    for prefix, rows in prefix_rows(entries):
        data = shard_payload(rows, weather, reports)
        token = hashlib.sha256(data).hexdigest()
        prior = previous.get(prefix)
        if prior and prior[0] == token:
            branches[prefix] = prior
        else:
            paths = set()
            path = write(prefix, rows, data, paths)
            branches[prefix] = [token, path, sorted(paths)]
    index = store.bytes("id-index.json", json_bytes({
        "prefixes": {prefix: branch[1] for prefix, branch in branches.items()},
    }))["path"]
    return index, branches


def indexed_event(root, index, event_id):
    token = event_prefix(event_id)
    if index.endswith("/"):
        for length in range(2, len(token) + 1, 2):
            path = root / index / f"{token[:length]}.json"
            if not path.is_file():
                return None
            shard = read_json(path)
            if "ids" in shard:
                return shard["ids"].get(event_id)
    else:
        for offset in range(0, len(token) + 1, 2):
            shard = read_json(root / index)
            if "ids" in shard:
                return shard["ids"].get(event_id)
            index = shard["prefixes"].get(token[offset:offset + 2])
            if index is None:
                return None
    raise ValueError("Invalid Fire Map event index")


class EventObjects:
    def __init__(self, versions, stage):
        self.versions, self.stage = versions, stage
        self.pending = []

    @staticmethod
    def key(files, links=None):
        hashes = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
        hashes.update({name: path.stem for name, path in (links or {}).items()})
        return digest(sorted(hashes.items()))

    def add(self, files, links=None):
        key = self.key(files, links)
        source = self.stage / key
        if not (self.versions / key).exists() and not source.exists():
            for name, data in files.items():
                path = source / "events" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            for name, asset in (links or {}).items():
                path = source / "events" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.hardlink_to(asset)
            self.pending.append(key)
        return key

    def commit(self):
        if self.pending:
            # A retry can reuse a visible object, so its contents and nested
            # directories must be durable even before the first rename.
            sync_batch(self.stage)
            for key in self.pending:
                (self.stage / key).rename(self.versions / key)
            self.pending.clear()
        sync(self.versions)


def catalogue_index(root, catalogue):
    assets = root / "v" / catalogue / "events/.assets.json"
    return read_json(assets)["id_index"] if assets.is_file() else f"v/{catalogue}/events/id/"


def read_footprints(db, keys):
    return {row["footprint_key"]: row["wkb"] for row in db.execute("""
        SELECT footprint_key, ST_AsBinary(footprint, 'NDR') AS wkb
        FROM fire_event_footprints WHERE footprint_key = ANY(%s)
    """, (sorted(keys),))}


def survivor(event_id, merged, resolved):
    chain = []
    visited = set()
    while event_id in merged and event_id not in resolved:
        if event_id in visited:
            raise ValueError("Cycle in Fire Map event lineage")
        visited.add(event_id)
        chain.append(event_id)
        event_id = merged[event_id]
    target = resolved.get(event_id, event_id)
    resolved.update(dict.fromkeys(chain, target))
    return target


def read_detail_rows(db, event_ids):
    if not event_ids:
        return {}
    rows = db.execute("""
        SELECT e.event_id, p.progression, p.frp_by_sensor, p.coverage, p.meteosat,
               history.rows AS history, passes.rows AS passes, first_pass.footprint AS first_footprint
        FROM fire_events e
        LEFT JOIN fire_event_products p ON (p.event_id, p.revision) = (e.event_id, e.current_revision)
        CROSS JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_array(revision, reason, recorded_at) ORDER BY revision DESC) AS rows
            FROM (
                SELECT revision, reason, recorded_at FROM fire_event_revisions
                WHERE event_id = e.event_id AND revision <= e.current_revision ORDER BY revision DESC LIMIT %s
            ) revisions
        ) history
        CROSS JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_array(observed_at, satellite, viirs_count,
                encode(ST_AsBinary(footprint, 'NDR'), 'hex')) ORDER BY observed_at DESC, pass_key DESC) AS rows
            FROM (
                SELECT observed_at, satellite, viirs_count, footprint, pass_key FROM fire_event_pass_metrics
                WHERE (event_id, revision) = (p.event_id, p.revision)
                ORDER BY observed_at DESC, pass_key DESC LIMIT %s
            ) recent
        ) passes
        LEFT JOIN LATERAL (
            SELECT ST_AsBinary(footprint, 'NDR') AS footprint FROM fire_event_pass_metrics
            WHERE (event_id, revision) = (p.event_id, p.revision)
            ORDER BY observed_at, pass_key LIMIT 1
        ) first_pass ON true
        WHERE e.event_id = ANY(%s)
    """, (MAX_HISTORY, MAX_PASSES, event_ids))
    return {row["event_id"]: row for row in rows}


def pass_series(rows, total, mask, fixed):
    passes, used = [], 0
    partial = len(rows) < total
    for when, satellite, pixels, wkb in rows:
        shape = scoped_footprint(wkb, mask, fixed)
        if shape is None:
            partial = True
            continue
        entry = {"observed_at": utc_text(datetime.fromisoformat(when)), "satellite": label(satellite),
                 "viirs_count": pixels}
        data, simplified = outline(shape, min(4000, PASS_BYTES - used)) if used < PASS_BYTES else (None, False)
        if data:
            entry["outline"] = json.loads(data)
            used += len(data)
        partial |= simplified or data is None
        passes.append(entry)
    return {"rows": list(reversed(passes)), "partial": partial}


def weather_product(row, publication_year):
    for key, source in (("era5_weather", ERA5_LAND_SOURCE), ("gfs_weather", GFS_SOURCE)):
        summary = row[key]
        if summary and (summary["sample_count"] or any(summary[name] is not None for name in ("rain_24h_mm", "rain_72h_mm"))):
            weather = {name: summary[name] for name in (
                "sample_count", "wind_speed_min_m_s", "wind_speed_max_m_s", "wind_from", "rh_min_pct",
                "temperature_max_c", "rain_24h_mm", "rain_72h_mm", "rain_end_at",
            )}
            weather["source"] = source["id"]
            if source == ERA5_LAND_SOURCE:
                weather["credit"] = era5_land_credit(publication_year)
            return weather
    return None


def event_detail(core, row, shape, public_shape, mask, fixed, catalog, context, sources, years, publication_year, weather=None,
                 tier=None):
    detail = {"version": DETAIL_VERSION, "history": [
        {"revision": revision, "reason": reason, "recorded_at": utc_text(datetime.fromisoformat(when))}
        for revision, reason, when in row["history"]
    ]}
    # Progression and context were computed before country clipping. Suppress
    # them when the private extent exceeds the publication scope.
    if mask.covers(shape):
        if row["progression"] is not None:
            # The ledger works out movement and Meteosat heat only for fires that are large by its own rule.
            detail.update(products_detail(row, tier or core["tier"]))
        if "meteosat" in detail:
            sources.add("lsasaf")
        if weather:
            detail["weather_file"] = "weather.json"
            sources.add(weather["source"])
        if context:
            detail["context"] = context
            if context.get("terrain"):
                sources.add("glo90")
            if context.get("settlement_band"):
                sources.add(GHSL_SOURCE["id"])
        if row["passes"] and core["tier"] != "sighting":
            detail["passes"] = pass_series(row["passes"], core["pass_count_by_sensor"].get("VIIRS", 0), mask, fixed)
        if row["first_footprint"]:
            first = transform(from_wkb(row["first_footprint"]), GRID_FROM_WGS84.transform, interleaved=False)
            near = catalog.nearest(first)
            if near["fixed_heat_distance_m"] is not None:
                detail["fixed_heat"] = {"band": distance_band(near["fixed_heat_distance_m"]),
                                        "version": label(near["fixed_heat_detector_version"])}
    if not detail.get("passes") and core["tier"] != "sighting":
        data, partial = outline(public_shape, 4000)
        if data:
            detail.update(overview=json.loads(data), overview_partial=partial)
    if core["tier"] in {"tracked", "large"} and (core["pass_count_by_sensor"].get("VIIRS") or 0) >= 2:
        area = transform(public_shape, GRID_FROM_WGS84.transform, interleaved=False).area
        if area >= 1_000_000:
            imagery = imagery_snapshots(public_shape.bounds, core["first_seen"], core["last_seen"])
            if imagery:
                detail["imagery"] = imagery
                sources.add(GIBS_SOURCE["id"])
    if (detail.get("coverage", {}).get("sky_counts")
            or core["status"]["key"].startswith(("firePass.notSeenClear.", "firePass.notSeenCloudy."))):
        sources.add(CLOUD_MASK_SOURCE["id"])
    detail["credits"] = event_credits(sources, years, publication_year)
    return detail


def bounded_summary(core):
    data = json_bytes(core)
    if len(data) <= SUMMARY_BYTES:
        return data
    passes = core["dossier"].get("passes")
    if passes:
        passes["partial"] = True
        for row in passes["rows"]:
            if row.pop("outline", None) is not None:
                data = json_bytes(core)
                if len(data) <= SUMMARY_BYTES:
                    return data
    raise ValueError("Fire Map event summary metadata exceeds the dossier byte limit")


def member_keys(db, ids):
    if not ids:
        return {}
    # A native key can include point coordinates. Apply the rule for points
    # before exposing keys, then check the clipped outline in event_rows.
    rows = db.execute("""
        SELECT m.event_id, d.source_key, ST_X(d.geom) AS longitude, ST_Y(d.geom) AS latitude
        FROM fire_event_members m
        JOIN detections d ON (d.id,d.observed_at) = (m.detection_id,m.observed_at)
        JOIN detection_enrichment e ON (e.detection_id,e.observed_at) = (d.id,d.observed_at)
        JOIN fire_map_threshold_setting s ON s.version = e.threshold_version
        JOIN fire_map_thresholds t ON t.version = s.version
            AND (t.reference_version,t.share_method_version) = (e.reference_version,e.share_method_version)
        LEFT JOIN detection_recorded_forest forest ON (forest.detection_id,forest.observed_at) = (d.id,d.observed_at)
        LEFT JOIN detection_steady_heat steady ON (steady.detection_id,steady.observed_at) = (d.id,d.observed_at)
        WHERE m.event_id = ANY(%s) AND d.workspace_id IS NULL AND d.source = ANY(%s)
          AND e.in_tree_cover IS NOT NULL AND (e.in_tree_cover OR forest.detection_id IS NOT NULL)
          AND steady.detection_id IS NULL
    """, (ids, list(POINT_SOURCES)))
    members = defaultdict(list)
    for row in rows:
        members[row["event_id"]].append((row["source_key"], row["longitude"], row["latitude"]))
    return members


def event_token(core_token, manifest, crops):
    return digest([core_token, manifest, crops.event_limit]) if manifest else core_token


def recent_entries(db, cached, cutoff, season_start, large=None):
    lower = cutoff - timedelta(days=7)
    recent = []
    for row in db.execute(RECENT_ROWS, (season_start, lower, cutoff)):
        event_id = row["event_id"]
        if not (entry := cached.get(event_id)) or entry[0] != row["sequence"] or entry[8:]:
            continue
        summary = row["summary"]
        seen = datetime.fromisoformat(summary["last_seen"])
        status = public_status(summary["status"])
        recent.append((seen, {
            "id": event_id, "tier": summary["tier"] if large is None else public_tier(summary["tier"], event_id in large),
            "last_seen": utc_text(seen),
            **{key: text(summary[key]) for key in ("state_name", "district_name")},
            **{key: integer(summary[key]) for key in ("state_lgd_code", "district_lgd_code")},
            "location": entry[2],
            "viirs_count": integer(summary.get("viirs_count")),
            "activity": "recently_observed" if seen >= cutoff - timedelta(days=1) else "recent",
            "status_key": status["key"], "status_count": status["count"],
        }))
    recent.sort(key=lambda item: (-item[0].timestamp(), item[1]["id"]))
    return [row for _, row in recent]


def alias_files(event_id, revision, target):
    return {f"{event_id}/summary.json": json_bytes({
        "schema_version": SCHEMA, "id": event_id, "kind": "merged", "revision": revision, "survivor": target,
    })}


def event_rows(db, prior, mask, fixed, catalog, objects, cutoff, context_version, publication_year,
               *, policy=None, crops=None, settlement_bands=False, limit=DEFAULT_EVENTS_PER_CYCLE,
               full_scan=False, season_start=None, steady=None, moved=None, large=None):
    # Fires that the farmland rule counts as other land keep their ledger rows and have no page.
    moved = moved or {}
    # A restored copy can predate retained history. Rebuild from the ledger
    # without carrying its cached dossiers or losing deletions.
    previous_mark = prior.get("watermark")
    dirty, watermark, recovery = read_changes(db, previous_mark or (["0", []] if prior else None), context_version)
    if recovery is not None:
        print("Event catalogue predates marker retention. Rebuilding from the ledger.", flush=True)
        prior = {}
        previous_mark = None
    saved_events = prior.get("current", {})
    saved_aliases = prior.get("aliases", {})
    same_policy = prior.get("policy") == policy
    saved_exclusions = prior.get("excluded", {}) if same_policy else {}
    excluded = saved_exclusions.copy()
    cached = (saved_events.copy() if same_policy else
              {event_id: [*entry[:3], None, *entry[4:]] for event_id, entry in saved_events.items()})
    public_aliases = saved_aliases.copy()
    pending = prior.get("pending", {})
    deferred = {}
    previous_start = datetime.fromisoformat(prior["season_start"]) if "season_start" in prior else None
    prune = prior.get("scope_prune")
    removals = set()
    if season_start is not None:
        if previous_start is None or season_start > previous_start:
            prune = ""
        if prune is not None and limit:
            # Walk the saved roster separately from the rebuild. The scope
            # query reads ledger metadata only and never spends a render slot.
            roster = sorted(event_id for event_id in saved_events.keys() | saved_aliases.keys() | excluded.keys()
                            if event_id > prune)
            page = roster[:limit]
            scoped = scope_rows(db, page, season_start)
            removals.update(event_id for event_id in page if not scoped.get(event_id, {}).get("in_scope"))
            prune = page[-1] if len(roster) > limit else None
    else:
        prune = None
    # The fires whose public size is not the one of the ledger, with the tier of the ledger.
    renamed = dict(prior.get("large_rule", ()))
    flips = set()
    if large is not None:
        shown = {event_id for event_id, entry in saved_events.items() if entry[7:] and entry[7] and entry[7]["tier"] == "large"}
        flips = {event_id for event_id in shown ^ (large & saved_events.keys()) if not saved_events[event_id][8:]}
    elif renamed:
        flips = renamed.keys() & saved_events.keys()
    # The rule changes all pages in one update, so these have a place outside the limit.
    limit += len(flips)
    wanted = dirty | pending.keys() | flips
    removals.update(moved.keys() & (saved_events.keys() | saved_aliases.keys()))
    wanted.update(prior.get("farmland", {}).keys() - moved.keys())
    rebuild = prior.get("rebuild") if same_policy and "watermark" in prior else ""
    if previous_start is not None and (season_start is None or season_start < previous_start):
        # Earlier IDs may have been passed over under the narrower scope.
        rebuild = ""
    if rebuild is not None and len(pending) < limit:
        size = max(MIN_REBUILD_PAGE, limit)
        page = [row["event_id"] for row in db.execute(REBUILD_IDS, (rebuild, size + 1))]
        wanted.update(page[:size])
        rebuild = page[size - 1] if len(page) > size else None
    if full_scan:
        wanted.update(row["event_id"] for row in db.execute("SELECT event_id FROM fire_events"))
        rebuild = None
    if prior.get("publication_year", publication_year) != publication_year:
        wanted.update(event_id for event_id, entry in saved_events.items()
                      if "lsasaf" in entry[4] or ERA5_LAND_SOURCE["id"] in entry[4])
    crop_limit = crops.event_limit if crops else None
    if prior.get("crop_limit") != crop_limit or (not crops and "watermark" not in prior):
        wanted.update(event_id for event_id, entry in saved_events.items() if len(entry) > 6 and entry[6])

    large_rows = [row for row in db.execute(LARGE_ROWS, (season_start is not None,))
                  if row["event_id"] not in moved] if crops else ()
    if rebuild is not None:
        # Keep the rolling listings useful while the archive is traversed.
        # Covered candidates still share the same per-cycle render budget.
        recent = db.execute(REBUILD_RECENT, (season_start, cutoff - timedelta(days=7), cutoff))
        priorities = (row for row in chain(large_rows, recent)
                      if row.get("current", True) and row["event_id"] not in moved and row["footprint_key"] and publishable(row["summary"])
                      and saved_exclusions.get(row["event_id"]) != row["footprint_key"]
                      and (not same_policy or not (saved := saved_events.get(row["event_id"]))
                           or not saved[3] or saved[0] != row["sequence"]))
        wanted.update(row["event_id"] for row in islice(priorities, limit))
    if crops:
        available = crops.remaining
        for row in large_rows:
            event_id = row["event_id"]
            if not available:
                break
            # Steady places get no pictures, so they must not use a slot.
            steady_place = same_policy and saved_events.get(event_id, ())[8:]
            if (row["current"] and row["footprint_key"] and publishable(row["summary"]) and not steady_place
                    and saved_exclusions.get(event_id) != row["footprint_key"] and crops.check_signature(row)):
                wanted.add(event_id)
                available -= 1

    if season_start is not None:
        scoped = scope_rows(db, wanted, season_start)
        in_scope = {event_id for event_id, row in scoped.items() if row["in_scope"]}
        # Scope-only exits are handled by the bounded sweep, even when a
        # backfill touches many of those IDs. Behind the cursor, an actual
        # ledger revision or deletion can invalidate a saved dossier.
        for event_id in wanted - in_scope:
            if prune is not None and event_id > prune:
                continue
            if saved := saved_events.get(event_id):
                if saved[0] != scoped.get(event_id, {}).get("sequence"):
                    removals.add(event_id)
            elif event_id in saved_aliases and event_id not in scoped:
                removals.add(event_id)
        wanted = in_scope

    wanted -= moved.keys()

    # A survivor can withdraw, merge again, or become public after a render
    # deferral. Revisit aliases of those events, including ancestors of aliases.
    if wanted:
        dependents = {row["event_id"] for row in db.execute(DEPENDENT_ALIASES, (sorted(wanted),))} - wanted
        if season_start is not None:
            dependents = {event_id for event_id, row in scope_rows(db, dependents, season_start).items()
                          if row["in_scope"]}
        wanted.update(dependents - moved.keys())
    rows = [row for batch in batches(sorted(wanted)) for row in db.execute(CANDIDATE_ROWS, (batch,))]
    rows.sort(key=lambda row: (row["event_id"] in flips, (row["summary"].get("last_seen") or "")
                               if not crops or row["summary"]["tier"] == "large" else ""), reverse=True)
    # Only requested IDs replace their saved entries. A missing ledger row
    # also drops the old entry.
    for event_id in wanted | removals:
        cached.pop(event_id, None)
        public_aliases.pop(event_id, None)
        excluded.pop(event_id, None)

    aliases = {}
    for batch in batches(rows):
        active = {}
        for row in batch:
            event_id, key = row["event_id"], row["footprint_key"]
            if not row["merged_into"] and key and publishable(row["summary"]):
                if saved_exclusions.get(event_id) == key:
                    excluded[event_id] = key
                else:
                    active[event_id] = row
        inspect = [row for event_id, row in active.items()
                   if limit or (same_policy and (saved := saved_events.get(event_id)) and saved[3]
                                and saved[0] == row["sequence"])]
        contexts = read_context(
            db, [row["event_id"] for row in inspect], context_version, settlement_bands=settlement_bands,
            heat_ids={row["event_id"] for row in inspect if row["summary"]["tier"] == HEAT},
        )
        tokens = {row["event_id"]: row for row in db.execute(TOKEN_ROWS, ([r["event_id"] for r in inspect],))} if inspect else {}
        changed = {}
        for row in inspect:
            event_id = row["event_id"]
            saved = saved_events.get(event_id)
            pictured = crops and row["summary"]["tier"] == "large"
            manifest = saved[6] if pictured and saved and len(saved) > 6 else None
            due = crops.due(row) if pictured and limit else None
            inputs = tokens[event_id]
            weather = weather_product(inputs, publication_year)
            stored = row["summary"]["tier"]
            tier = stored if large is None else public_tier(stored, event_id in large)
            renamed.pop(event_id, None)
            if tier != stored:
                renamed[event_id] = stored
            token = digest([row["sequence"], inputs["input_digest"], contexts.get(event_id),
                            publication_year if inputs["has_meteosat"] else None, weather, *([tier] if tier != stored else [])])
            if same_policy and saved and not due and saved[3] == event_token(token, manifest, crops):
                cached[event_id] = saved
            elif limit:
                changed[event_id] = token, weather, manifest, due, tier
                limit -= 1
        changed_ids = list(changed)
        details = read_detail_rows(db, changed_ids)
        members = member_keys(db, changed_ids)
        summaries = ({row["event_id"]: row["summary"] for row in db.execute(RENDER_SUMMARIES, (changed_ids,))}
                     if changed_ids else {})
        keys = {active[event_id]["footprint_key"] for event_id in changed}
        keys.update(row["alias_footprint"] for row in batch if row["alias_footprint"])
        footprints = read_footprints(db, keys) if keys else {}
        for row in batch:
            event_id = row["event_id"]
            if row["merged_into"]:
                if row["alias_footprint"] and scoped_footprint(footprints[row["alias_footprint"]], mask, fixed):
                    aliases[event_id] = row
                continue
            if event_id not in active or event_id in cached:
                continue
            if event_id not in changed:
                saved = saved_events.get(event_id)
                deferred[event_id] = row["sequence"] if not saved or saved[0] != row["sequence"] else None
                if saved:
                    cached[event_id] = saved if same_policy else [*saved[:3], None, *saved[4:]]
                continue
            token, weather, manifest, due, tier = changed[event_id]
            wkb = footprints[row["footprint_key"]]
            public_shape = scoped_footprint(wkb, mask, fixed)
            if public_shape is None:
                excluded[event_id] = row["footprint_key"]
                if due:
                    crops.checked(event_id, due, 30)
                continue
            core = event_core({**row, "summary": summaries[event_id]})
            stored, core["tier"] = core["tier"], tier
            context = contexts.get(event_id)
            steady_place = mark_steady(core, public_shape, steady)
            if steady_place:
                context = {key: value for key, value in (context or {}).items() if key != "settlement_band"}
                manifest = None
                if crops:
                    crops.release(event_id, due)
            seen = datetime.fromisoformat(core["last_seen"])
            used = {series["source"] for groups in core["frp_by_sensor"].values() for series in groups}
            used.update({"worldcover", "natural_earth"})
            if any(core[key] for key in ("state_name", "district_name", "state_lgd_code", "district_lgd_code")):
                used.update({"lgd", "survey_of_india"})
            years = set()
            if "cdse" in used:
                first = datetime.fromisoformat(core["first_seen"]) - timedelta(days=1)
                last = seen + timedelta(days=1)
                years.update(range(first.year, last.year + 1))
            data, partial = outline(public_shape)
            location = [round(value, PRECISION) for value in public_shape.representative_point().coords[0]]
            files = {}
            core["footprint"] = {"file": "outline.geojson", "partial": partial} if data else None
            if data:
                files[f"{event_id}/outline.geojson"] = data
            core["dossier"] = event_detail(core, details[event_id], from_wkb(wkb), public_shape, mask, fixed,
                                           catalog, context, used, years, publication_year, weather,
                                           HEAT if steady_place else stored)
            links = None
            if crops and stored == "large" and not steady_place:
                manifest = crops.update(core, public_shape.bounds, manifest, due)
                if manifest:
                    core["dossier"]["optical_imagery"] = f"imagery/{manifest}"
                    links, optical_sources = crops.publication_assets(event_id, manifest)
                    used.update(optical_sources)
            files[f"{event_id}/summary.json"] = bounded_summary(core)
            if "weather_file" in core["dossier"]:
                files[f"{event_id}/weather.json"] = json_bytes(weather)
            files[f"{event_id}/association.json"] = json_bytes({
                "location": location, "recorded_at": utc_text(row["recorded_at"]),
                "source_keys": sorted({key for key, lon, lat in members.get(event_id, ())
                                       if intersects_xy(public_shape, lon, lat)}),
            })
            key = objects.add(files, links)
            # The change feed reads the sequence and object key from this entry.
            entry = [row["sequence"], key, location, event_token(token, manifest, crops), sorted(used), sorted(years),
                     manifest, directory_row(core), *([True] if steady_place else [])]
            cached[event_id] = entry

    merged = ({row["event_id"]: row["merged_into"] for row in db.execute(MERGE_TARGETS, (list(aliases),))}
              if aliases else {})
    resolved = {}
    for event_id, row in aliases.items():
        revision = row["revision"]
        target = survivor(event_id, merged, resolved)
        if target not in cached and target not in deferred:
            continue
        files = alias_files(event_id, revision, target)
        if target in cached and (objects.versions / objects.key(files)).exists():
            public_aliases[event_id] = [revision, target]
        elif target in cached and limit:
            objects.add(files)
            public_aliases[event_id] = [revision, target]
            limit -= 1
        else:
            saved_alias = saved_aliases.get(event_id)
            deferred[event_id] = row["sequence"] if not saved_alias or saved_alias[0] != revision else None
            if saved := saved_events.get(event_id):
                cached[event_id] = saved if same_policy else [*saved[:3], None, *saved[4:]]
    for event_id in aliases.keys() & deferred.keys():
        if (saved := saved_aliases.get(event_id)) and (saved[1] in cached or saved[1] in public_aliases):
            public_aliases[event_id] = saved

    cached = dict(sorted(cached.items()))
    if crops:
        ordered = {}
        for row in large_rows:
            event_id = row["event_id"]
            if entry := cached.get(event_id):
                if row["current"]:
                    ordered[event_id] = entry
                if entry[0] == row["sequence"] and not entry[8:]:
                    crops.eligible[row["summary"]["first_seen"][:4]] += 1
        cached = {**ordered, **cached}
    if removals:
        targets = {event_id: alias[1] for event_id, alias in public_aliases.items()}
        resolved = {}
        public_aliases = {event_id: alias for event_id, alias in public_aliases.items()
                          if survivor(event_id, targets, resolved) in cached}
    public_aliases = dict(sorted(public_aliases.items()))
    public = {event_id: entry[1] for event_id, entry in cached.items()}
    public.update({event_id: objects.key(alias_files(event_id, *entry)) for event_id, entry in public_aliases.items()})
    recent = recent_entries(db, cached, cutoff, season_start, large)
    sources = {source for entry in cached.values() for source in entry[4]}
    sentinel_years = {year for entry in cached.values() for year in entry[5]}
    checkpoint = {"watermark": watermark, "publication_year": publication_year, "crop_limit": crop_limit}
    if recovery_floor := recovery or prior.get("marker_recovery"):
        checkpoint["marker_recovery"] = recovery_floor
    if season_start is not None:
        checkpoint["season_start"] = utc_text(season_start)
    if prune is not None:
        checkpoint["scope_prune"] = prune
    if moved:
        checkpoint["farmland"] = dict(sorted(moved.items()))
    if large is not None:
        checkpoint["large_rule"] = {event_id: tier for event_id, tier in sorted(renamed.items()) if event_id in cached}
    if rebuild is not None:
        checkpoint["rebuild"] = rebuild
        if prior.get("archive_feed_hold", previous_mark is None):
            checkpoint["archive_feed_hold"] = True
    if deferred:
        checkpoint["pending"] = dict(sorted(deferred.items()))
    return public, cached, public_aliases, recent, sources, sentinel_years, excluded, deferred, checkpoint


def scoped_ground_reports(db, reports, current, season_start):
    if not reports:
        return {}
    kept, unknown = {}, len(reports)
    for batch in batches(sorted(reports)):
        for row in db.execute(CANDIDATE_ROWS, (batch,)):
            event = row["event_id"]
            if row["merged_into"] or not row["footprint_key"] or not publishable(row["summary"]):
                continue
            unknown -= 1
            if event in current and in_page_scope(row["summary"], season_start):
                kept[event] = {"schema_version": 1, "event_id": event, "reports": reports[event]}
    if unknown:
        logging.getLogger(__name__).warning("Ground reports did not match %d eligible catalogue events", unknown)
    return kept


def build_events(db, root, cutoff, mask, sites, policy, previous, *, context_version=None, publication_year=None,
                 crops=None, settlement_bands=False, limit=DEFAULT_EVENTS_PER_CYCLE, full_scan=False,
                 event_scope=DEFAULT_EVENT_SCOPE, ground_reports=None, steady=None, moved=None, large=None):
    season_start = event_season_start(cutoff, event_scope)
    versions = root / "v"
    versions.mkdir(exist_ok=True)
    catalog = FixedHeatCatalog(db)
    policy_inputs = [SCHEMA, DETAIL_VERSION, ASSOCIATION_VERSION, IMAGERY_POLICY_VERSION,
                     policy, context_version, catalog.digest.hex()]
    if settlement_bands:
        policy_inputs.append("settlement_bands")
    if steady:
        policy_inputs.append(steady.digest)
    policy = digest(policy_inputs)
    prior = read_json(versions / previous / "events/.refs.json") if previous else {}
    prior.pop("ids", None)
    fixed = STRtree([transform(box(x * 500, y * 500, (x + 1) * 500, (y + 1) * 500),
                               GRID_TO_WGS84.transform, interleaved=False) for x, y in sites])
    with tempfile.TemporaryDirectory(prefix="stage-events-", dir=root / ".publisher") as directory:
        objects = EventObjects(versions, Path(directory))
        public, current, aliases, recent, sources, sentinel_years, excluded, deferred, checkpoint = event_rows(
            db, prior, mask, fixed, catalog, objects, cutoff, context_version, publication_year or cutoff.year,
            policy=policy, crops=crops, settlement_bands=settlement_bands, limit=limit, full_scan=full_scan,
            season_start=season_start, steady=steady, moved=moved, large=large)
        directory_start = event_season_start(cutoff, "season-large")
        lists = {"directory": directory_listing(current, versions, directory_start, large),
                 "listing": listing(recent, 128, LISTING_BYTES),
                 "home": listing((item for item in recent if item["tier"] != "sighting"), 24, HOME_BYTES)}
        list_paths = {name: object_path(f"{name}.json", hashlib.sha256(data).hexdigest())
                      for name, data in lists.items()}
        state = {"policy": policy, "ids": sorted(set(public.values())), "current": current,
                 "aliases": aliases, **checkpoint}
        reports = scoped_ground_reports(db, ground_reports, current, season_start)
        if reports:
            state["ground_reports"] = digest(reports)
        if excluded:
            state["excluded"] = dict(sorted(excluded.items()))
        sequence = min((seq for seq in deferred.values() if seq is not None), default=None)
        if checkpoint.get("archive_feed_hold"):
            # Without a prior watermark, unvisited IDs can contain older
            # revisions than any known deferral.
            sequence = 1
        if sequence is not None:
            state["deferred_sequence"] = sequence
        refs = json_bytes(state)
        prior_events = versions / previous / "events" if previous else None
        prior_assets = (read_json(prior_events / ".assets.json")
                        if prior_events and (prior_events / ".assets.json").is_file() else {})
        if (prior_assets and not objects.pending and all(prior_assets.get(name) == path for name, path in list_paths.items())
                and sha256(prior_events / ".refs.json") == hashlib.sha256(refs).hexdigest()):
            catalogue = previous
            assets = prior_assets
        else:
            weather_sources = {ERA5_LAND_SOURCE["id"], GFS_SOURCE["id"]}
            weather = {event_id for event_id, entry in current.items() if weather_sources.intersection(entry[4])}
            branches = read_json(prior_events / ".index.json") if prior_assets else {}
            known = {*prior_assets.values(), *(path for branch in branches.values() for path in branch[2])}
            store = ObjectStore(root, Path(directory) / "assets", known)
            report_paths = {event: store.bytes("ground-reports.json", json_bytes(record))["path"]
                            for event, record in reports.items()}
            index, branches = write_event_index(store, public, weather, branches, report_paths)
            assets = {"id_index": index, **list_paths}
            for name, data in lists.items():
                store.bytes(f"{name}.json", data)
            store.commit()
            catalogue = objects.add({
                ".refs.json": refs, ".assets.json": json_bytes(assets), ".index.json": json_bytes(branches),
            })
            objects.commit()
            sync(root)
    carried = sum(event_id in public for event_id in deferred)
    return catalogue, {"schema_version": SCHEMA, **assets}, sources, sentinel_years, (
        len(public) - carried, len(public) + len(deferred) - carried)


# Catalogue folders are named by their content, so a catalogue's references
# never change. Parsing every retained catalogue's references on each cycle
# held hundreds of megabytes at once; a cycle now reads only new catalogues.
_catalogue_ids = {}


def catalogue_ids(versions, catalogue):
    key = versions / catalogue
    ids = _catalogue_ids.get(key)
    if ids is None:
        ids = _catalogue_ids[key] = frozenset(read_json(key / "events/.refs.json")["ids"])
    return ids


def expired_event_objects(versions, catalogues):
    retained = set(catalogues)
    for catalogue in catalogues:
        retained.update(catalogue_ids(versions, catalogue))
    current = {versions / catalogue for catalogue in catalogues}
    for key in [key for key in _catalogue_ids if key.parent == versions and key not in current]:
        del _catalogue_ids[key]
    return [path for path in versions.iterdir() if HASH.fullmatch(path.name)
            and path.name not in retained and (path / "events").is_dir()]
