"""Disk-backed reference grouping and review metrics for the calibration archive."""

import hashlib
import heapq
import json
import math
import re
import sqlite3
from collections import Counter, defaultdict
from datetime import UTC, datetime
from functools import lru_cache
from itertools import groupby, islice
from pathlib import Path

import pyarrow.parquet as pq
from shapely import STRtree, from_wkb, to_wkb, union_all

from feature_export import file_hash
from parameters import FORMAT_VERSION, canonical, digest, read_json, source_hash, validate_config

from fire_link_geometry import SAME_PASS
from tracking_geometry import projected

STRONG = {"n", "h", "nominal", "high"}
COARSE = {"MODIS", "SLSTR", "SEVIRI"}
ALGORITHM = "reference-3"
PASS_GRACE_SECONDS = 4 * 3600
BUFFER_SECONDS = 72 * 3600
ACQUISITION_DELIVERY_LAG_SECONDS = 3600
EDGE_LIMIT = 1_000_000

FEATURE_TABLE = """
CREATE TABLE features (
    key TEXT PRIMARY KEY, observed REAL, arrival REAL, pass_key TEXT, instrument TEXT,
    longitude REAL, latitude REAL, footprint BLOB, confidence TEXT, share REAL, fixed INTEGER,
    source TEXT, state INTEGER, district INTEGER, width REAL, pass_method TEXT, pass_end REAL
);
CREATE INDEX feature_pass ON features (instrument, pass_key, observed, key);
CREATE TABLE replacements (key TEXT PRIMARY KEY, arrival REAL, footprint BLOB);
"""

CLUSTER_TABLES = """
DROP TABLE IF EXISTS search;
DROP TABLE IF EXISTS clusters;
CREATE TABLE clusters (
    id INTEGER PRIMARY KEY, key TEXT UNIQUE, pass_key TEXT, observed REAL, arrival REAL,
    footprint BLOB, viirs INTEGER, eligible INTEGER, fixed INTEGER, min_x REAL, min_y REAL,
    max_x REAL, max_y REAL, longitude REAL, latitude REAL, state INTEGER, district INTEGER,
    source TEXT, width REAL, utc_event TEXT, delivery_event TEXT, sealed_event TEXT,
    close_at REAL, release_at REAL, member_hash TEXT
);
CREATE VIRTUAL TABLE search USING rtree (id, min_x, max_x, min_y, max_y, earliest, latest);
"""


def database(path):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.executescript("""
        PRAGMA cache_size = -65536;
        PRAGMA temp_store = FILE;
        PRAGMA threads = 0;
        PRAGMA synchronous = OFF;
    """)
    return db


def import_features(db, root, manifest, arrival_replay, delay_every, delay_hours, replace_every, replacement_hours,
                    arrival_clock):
    root = root.resolve()
    db.executescript(FEATURE_TABLE)
    counters = Counter(exported=0, usable=0, missing_or_invalid_footprint=0, unsupported_instrument=0,
                       earlier_provider_versions=0, injected_replacements=0, injected_delays=0, replacements_applied=0)

    def values(batch, replacements):
        for row in batch.to_pylist():
            counters["exported"] += 1
            instrument = row["instrument"]
            geom = projected(row["footprint"]) if instrument in COARSE or instrument == "VIIRS" else None
            if geom is None:
                counters["missing_or_invalid_footprint" if instrument in COARSE or instrument == "VIIRS"
                         else "unsupported_instrument"] += 1
                continue
            counters["usable"] += 1
            observed = row["observed_at"].timestamp()
            delivery = row["delivered_at"].timestamp()
            initial = row["initial_delivery_at"].timestamp()
            had_replacement = initial < delivery
            if had_replacement:
                counters["earlier_provider_versions"] += 1
            if arrival_clock == "acquisition":
                replacement_lag = delivery - initial
                initial = observed + ACQUISITION_DELIVERY_LAG_SECONDS
                delivery = initial + replacement_lag
            selector = int(row["key"][:16], 16)
            inject_replacement = replace_every and selector % replace_every == 0
            if inject_replacement:
                delivery += replacement_hours * 3600
                counters["injected_replacements"] += 1
            if delay_every and (selector // 257) % delay_every == 0:
                delivery += delay_hours * 3600
                counters["injected_delays"] += 1
            footprint = to_wkb(geom)
            if arrival_replay and (had_replacement or inject_replacement):
                # Stage the earlier, unready version under the same observation
                # key. Only its final version can seal the pass.
                replacements.append((row["key"], delivery, footprint))
                delivery, footprint = initial, None
            pass_end = row.get("pass_end_at")
            yield (
                row["key"], observed, delivery, row["pass_key"], instrument, row["longitude"], row["latitude"],
                footprint, row["confidence"], row["tree_cover_share"], row["fixed_heat"], row["source"],
                row["state_lgd_code"], row["district_lgd_code"], max(row["scan_m"] or 0, row["track_m"] or 0),
                row["pass_method"], pass_end.timestamp() if pass_end else observed,
            )

    for day in manifest["days"]:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day["day"]):
            raise ValueError("Invalid day partition")
        base = root / f"day={day['day']}"
        before = counters["exported"]
        for entry in day["files"]:
            name = entry["path"]
            if not re.fullmatch(r"tile=-?\d+_-?\d+/part-\d+\.parquet", name):
                raise ValueError("Invalid Parquet partition path")
            file = base / name
            if not file.resolve().is_relative_to(root) or file_hash(file) != entry["sha256"]:
                raise ValueError(f"Parquet checksum failed for {day['day']}/{name}")
            with pq.ParquetFile(file) as parquet:
                for batch in parquet.iter_batches(batch_size=4096, use_threads=False):
                    replacements = []
                    db.executemany("INSERT INTO features VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                   values(batch, replacements))
                    db.executemany("INSERT INTO replacements VALUES (?, ?, ?)", replacements)
        if day["rows"] is not None and counters["exported"] - before != day["rows"]:
            raise ValueError(f"Parquet row count failed for {day['day']}")
        db.commit()
    for row in db.execute("SELECT * FROM replacements ORDER BY arrival, key"):
        updated = db.execute("UPDATE features SET arrival = ?, footprint = ? WHERE key = ? AND footprint IS NULL",
                             (row["arrival"], row["footprint"], row["key"]))
        counters["replacements_applied"] += updated.rowcount
    db.executescript("DROP TABLE replacements")
    return dict(counters)


class Sample:
    """Keep the lowest deterministic content hashes in each review stratum."""

    def __init__(self, size):
        self.size = size
        self.groups = defaultdict(list)

    def add(self, kind, **entry):
        item = dict(entry, stratum=kind)
        group = self.groups[kind]
        body = canonical(item)
        key = -int.from_bytes(hashlib.sha256(body).digest())
        candidate = (key, body)
        if len(group) < self.size:
            heapq.heappush(group, candidate)
        elif candidate > group[0]:
            heapq.heapreplace(group, candidate)

    def rows(self):
        groups = [iter([json.loads(body) for _, body in sorted(group, reverse=True)])
                  for _, group in sorted(self.groups.items())]
        result = []
        while groups and len(result) < self.size:
            remaining = []
            for group in groups:
                entry = next(group, None)
                if entry is not None:
                    result.append(entry)
                    remaining.append(group)
                    if len(result) == self.size:
                        break
            groups = remaining
        return result


def bridges(graph):
    """Yield graph edges whose removal separates two groups of at least three pixels."""
    discovered = {}
    low = {}
    sizes = {}
    for start in graph:
        if start in discovered:
            continue
        discovered[start] = low[start] = len(discovered)
        sizes[start] = 1
        stack = [(start, iter(graph[start]))]
        candidates = []
        while stack:
            node, neighbors = stack[-1]
            other = next(neighbors, None)
            if other is None:
                stack.pop()
                if stack:
                    parent = stack[-1][0]
                    sizes[parent] += sizes[node]
                    low[parent] = min(low[parent], low[node])
                    if low[node] > discovered[parent] and sizes[node] >= 3:
                        candidates.append((parent, node))
                continue
            if other not in discovered:
                discovered[other] = low[other] = len(discovered)
                sizes[other] = 1
                stack.append((other, iter(graph[other])))
            elif len(stack) == 1 or other != stack[-2][0]:
                low[node] = min(low[node], discovered[other])
        for parent, node in candidates:
            if sizes[start] - sizes[node] >= 3:
                yield parent, node


def location(row):
    return {"longitude": row["longitude"], "latitude": row["latitude"],
            "state_lgd_code": row["state"], "district_lgd_code": row["district"]}


@lru_cache(maxsize=4096)
def month(utc_day_number):
    return datetime.fromtimestamp(utc_day_number * 86400, UTC).strftime("%Y-%m")


def region_month(row):
    return f"{month(int(row['observed'] // 86400))}/{row['state'] or 'unknown'}"


def per_pass(rows, params, stats, sample, regional):
    shapes = from_wkb([row["footprint"] for row in rows])
    tree = STRtree(shapes)
    strong = [(row["confidence"] or "").lower() in STRONG for row in rows]
    parent = list(range(len(rows)))
    graph = defaultdict(list)
    weak = defaultdict(list)

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    edges = 0
    for i, row in enumerate(rows):
        for value in tree.query(shapes[i], predicate="dwithin", distance=params.adjacency_gap_m):
            j = int(value)
            if j <= i or row["fixed"] != rows[j]["fixed"]:
                continue
            if abs(row["observed"] - rows[j]["observed"]) > params.near_neighbor_seconds:
                continue
            if strong[i] and strong[j]:
                left, right = root(i), root(j)
                if left != right:
                    parent[max(left, right)] = min(left, right)
                graph[i].append(j)
                graph[j].append(i)
                edges += 1
            elif strong[i] or strong[j]:
                low, high = (j, i) if strong[i] else (i, j)
                weak[low].append(high)
                edges += 1
            if edges > EDGE_LIMIT:
                raise ValueError("A pass exceeded the adjacency edge budget. Replay a narrower range or smaller gap.")
    for i, j in bridges(graph):
        stats["dense_graph_bridges"] += 1
        regional[region_month(rows[i])]["dense_graph_bridges"] += 1
        sample.add("dense_graph_bridge", key=rows[i]["key"], other=rows[j]["key"], **location(rows[i]))
    groups = defaultdict(list)
    for i, row in enumerate(rows):
        if strong[i]:
            groups[root(i)].append(i)
            continue
        candidates = {root(neighbor) for neighbor in weak[i]}
        if len(candidates) == 1:
            groups[candidates.pop()].append(i)
        else:
            stats["unassigned_low_or_unknown_confidence"] += 1
            regional[region_month(row)]["unassigned_low_or_unknown_confidence"] += 1
            if len(candidates) > 1:
                stats["low_confidence_bridges"] += 1
                regional[region_month(row)]["low_confidence_bridges"] += 1
                sample.add("low_confidence_bridge", key=row["key"],
                           candidate_keys=sorted(rows[c]["key"] for c in candidates), **location(row))
    for group in groups.values():
        members = [rows[index] for index in group]
        anchor = min(members, key=lambda row: (row["observed"], row["key"]))
        yield members, anchor, union_all(shapes[group])


def cluster(db, params, threshold, stats, sample, max_pass_rows, regional, keep_members):
    db.executescript(CLUSTER_TABLES)
    db.execute("DROP TABLE IF EXISTS members")
    if keep_members:
        db.execute("CREATE TABLE members (key TEXT PRIMARY KEY, cluster_id INTEGER NOT NULL)")
    passes = db.execute("SELECT * FROM features WHERE instrument = 'VIIRS' ORDER BY pass_key, observed, key")
    for key, items in groupby(passes, key=lambda row: row["pass_key"]):
        rows = list(islice(items, max_pass_rows + 1))
        if len(rows) > max_pass_rows:
            raise ValueError(f"Pass {key} exceeded the row budget. Replay a narrower date range.")
        pass_arrival = max(row["arrival"] for row in rows)
        closed = max(pass_arrival, max(max(row["observed"], row["pass_end"]) for row in rows) + PASS_GRACE_SECONDS)
        stats["pass_keys"] += 1
        stats["inferred_pass_keys"] += rows[0]["pass_method"] == "time"
        stats["inventory_pass_keys"] += rows[0]["pass_method"] == "inventory"
        for members, anchor, shape in per_pass(rows, params, stats, sample, regional):
            bounds = shape.bounds
            eligible = sum(row["share"] is not None and row["share"] >= threshold for row in members)
            saved = db.execute("""
                INSERT INTO clusters (key, pass_key, observed, arrival, footprint, viirs, eligible, fixed,
                                      min_x, min_y, max_x, max_y, longitude, latitude, state, district, source, width, close_at, member_hash)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (anchor["key"], key, anchor["observed"], pass_arrival, to_wkb(shape), len(members), eligible,
                  anchor["fixed"], *bounds, anchor["longitude"], anchor["latitude"], anchor["state"], anchor["district"],
                  anchor["source"], max(row["width"] for row in members), closed,
                  digest(sorted(row["key"] for row in members))))
            if keep_members:
                db.executemany("INSERT INTO members VALUES (?, ?)", ((row["key"], saved.lastrowid) for row in members))
            x0, y0, x1, y1 = bounds
            db.execute("INSERT INTO search VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (saved.lastrowid, x0, x1, y0, y1, anchor["observed"], anchor["observed"]))
    db.executescript("""
        CREATE INDEX clusters_utc ON clusters (observed, key);
        CREATE INDEX clusters_delivery ON clusters (arrival, observed, key);
    """)


def seal_batches(db, buffer_seconds=BUFFER_SECONDS):
    """Close one batch of ready passes at a time, using acquisition order inside each batch."""
    db.execute("CREATE INDEX clusters_close ON clusters (close_at, pass_key)")
    releases = []
    batches = 0
    deadline = None
    for row in db.execute("SELECT DISTINCT close_at, pass_key FROM clusters ORDER BY close_at, pass_key"):
        if deadline is None or row["close_at"] >= deadline:
            deadline = row["close_at"] + buffer_seconds
            batches += 1
        releases.append((deadline, row["pass_key"]))
    db.execute("CREATE INDEX clusters_pass ON clusters (pass_key)")
    db.executemany("UPDATE clusters SET release_at = ? WHERE pass_key = ?", releases)
    db.execute("CREATE INDEX clusters_release ON clusters (release_at, observed, key)")
    return batches


def search_clusters(db, shape, time, margin, seconds, label, where="", extra=()):
    x0, y0, x1, y1 = shape.bounds
    return db.execute(f"""
        SELECT c.*, c.{label} AS event FROM search s CROSS JOIN clusters c ON c.id = s.id
        WHERE s.max_x >= ? AND s.min_x <= ? AND s.max_y >= ? AND s.min_y <= ?
          AND s.latest >= ? AND s.earliest <= ? AND c.observed BETWEEN ? AND ?
          AND c.{label} IS NOT NULL {where}
    """, (x0 - margin, x1 + margin, y0 - margin, y1 + margin, time - seconds, time + seconds,
          time - seconds, time + seconds, *extra))


def link(db, params, label, sample, regional, *, decision=None):
    order = {
        "utc_event": "observed, key",
        "delivery_event": "arrival, observed, key",
        "sealed_event": "release_at, observed, key",
    }[label]
    window = params.maximum_gap_hours * 3600
    stats = Counter(same_pass_competitors=0, competing_events=0, near_repeat_new_events=0)
    for row in db.execute(f"SELECT * FROM clusters WHERE {label} IS NULL ORDER BY {order}"):
        shape = from_wkb(row["footprint"])
        candidates = set()
        nearby = accepted = None
        for match in search_clusters(
            db, shape, row["observed"], params.cap_radius_m, window * 2, label,
            "AND c.pass_key <> ? AND c.fixed = ?", (row["pass_key"], row["fixed"])
        ):
            elapsed = abs(row["observed"] - match["observed"])
            if elapsed == 0:
                continue
            distance = shape.distance(from_wkb(match["footprint"]))
            allowance = min(params.cap_radius_m, params.geolocation_allowance_m + params.spread_m_per_hour * elapsed / 3600)
            if elapsed <= window and distance <= allowance:
                candidates.add(match["event"])
                neighbor = (distance, elapsed, match["key"])
                if accepted is None or neighbor < accepted:
                    accepted = neighbor
                if len(candidates) > 1 and decision is None:
                    break
            if distance <= params.cap_radius_m:
                neighbor = (distance, elapsed, match["key"])
                if nearby is None or neighbor < nearby:
                    nearby = neighbor
        outcome = "new"
        if len(candidates) == 1:
            event = next(iter(candidates))
            # One cluster from this pass can continue an existing event.
            used = db.execute(
                f"SELECT 1 FROM clusters WHERE {label} = ? AND pass_key = ? LIMIT 1", (event, row["pass_key"])
            ).fetchone()
            if used:
                outcome = "same_pass_competition"
                stats["same_pass_competitors"] += 1
                regional[region_month(row)]["same_pass_competitors"] += 1
                sample.add("same_pass_competition", key=row["key"], event=event, **location(row))
            else:
                db.execute(f"UPDATE clusters SET {label} = ? WHERE id = ?", (event, row["id"]))
                if decision is not None:
                    decision(row["key"], event, accepted[2], "linked", (event,))
                if label == "utc_event":
                    sample.add("accepted_link", key=row["key"], other=accepted[2], event=event, **location(row))
                continue
        elif candidates:
            outcome = "ambiguous"
            stats["competing_events"] += 1
            regional[region_month(row)]["competing_events"] += 1
            sample.add("competing_events", key=row["key"], candidate_events=sorted(candidates), **location(row))
        elif nearby:
            stats["near_repeat_new_events"] += 1
            regional[region_month(row)]["near_repeat_new_events"] += 1
            sample.add("near_repeat", key=row["key"], other=nearby[2], **location(row))
        event = hashlib.sha256(row["key"].encode()).hexdigest()[:32]
        db.execute(f"UPDATE clusters SET {label} = ? WHERE id = ?", (event, row["id"]))
        if decision is not None:
            decision(row["key"], event, None, outcome, tuple(sorted(candidates)))
    return dict(stats)


def coarse_matches(db, params, label, sample, regional, *, decision=None):
    stats = Counter({"attached": 0, "ambiguous": 0, "unmatched": 0})
    query = "SELECT * FROM features WHERE instrument IN ('MODIS', 'SLSTR', 'SEVIRI') ORDER BY instrument, pass_key, observed, key"
    for row in db.execute(query):
        shape = from_wkb(row["footprint"])
        hours = params.meteosat_match_hours if row["instrument"] == "SEVIRI" else params.coarse_match_hours
        matches = set()
        for cluster_row in search_clusters(db, shape, row["observed"], params.coarse_match_margin_m, hours * 3600, label):
            if shape.distance(from_wkb(cluster_row["footprint"])) <= params.coarse_match_margin_m:
                matches.add(cluster_row["event"])
                if len(matches) > 1 and decision is None:
                    break
        outcome = ("unmatched", "attached", "ambiguous")[min(len(matches), 2)]
        if decision is not None:
            decision(row["key"], outcome, next(iter(matches)) if len(matches) == 1 else None, tuple(sorted(matches)))
        stats[outcome] += 1
        regional[region_month(row)][f"coarse_{outcome}"] += 1
        if outcome == "ambiguous":
            sample.add("coarse_ambiguity", key=row["key"], sensor=row["instrument"],
                       candidate_events=sorted(matches), **location(row))
    return dict(stats)


def event_metrics(db, params, label, sample, regional, *, decision=None):
    tiers = Counter(sighting=0, tracked=0, large=0, persistent_stationary_heat=0)
    eligible_tiers = tiers.copy()
    stationary_rows = total_viirs = singletons = confirmed_events = 0
    assignments = hashlib.sha256()
    query = f"SELECT * FROM clusters ORDER BY {label}, observed, key"
    for event, items in groupby(db.execute(query), lambda row: row[label]):
        first = next(items)
        assignments.update(canonical([event, first["member_hash"]]))
        box = [first[name] for name in ("min_x", "min_y", "max_x", "max_y")]
        count, viable, passes = first["viirs"], first["eligible"], 1
        latest = first["observed"]
        looks = {first["pass_key"].split("|")[0]: latest}
        wide = first["width"]
        for row in items:
            assignments.update(canonical([event, row["member_hash"]]))
            satellite = row["pass_key"].split("|")[0]
            passes += row["observed"] - looks.get(satellite, -math.inf) > SAME_PASS.total_seconds()
            looks[satellite] = row["observed"]
            count += row["viirs"]
            viable += row["eligible"]
            latest = row["observed"]
            wide = max(wide, row["width"])
            box = [min(box[0], row["min_x"]), min(box[1], row["min_y"]),
                   max(box[2], row["max_x"]), max(box[3], row["max_y"])]
        extent = math.hypot(box[2] - box[0], box[3] - box[1])
        total_viirs += count
        confirmed_events += first["fixed"]
        singletons += passes == 1
        if first["fixed"] or (passes >= params.stationary_min_passes and extent <= params.stationary_max_extent_m):
            tier = "persistent_stationary_heat"
            stationary_rows += count
        elif passes >= params.large_min_passes and count >= params.large_min_viirs:
            tier = "large"
        elif passes >= params.tracked_min_passes:
            tier = "tracked"
        else:
            tier = "sighting"
        public = viable >= count * params.public_min_tree_cover_share
        tiers[tier] += 1
        eligible_tiers[tier] += public
        region = regional[region_month(first)]
        region[f"tier_{tier}"] += 1
        region[f"eligible_{tier}"] += public
        region["event_start_viirs"] += count
        region["single_pass_events"] += passes == 1
        detail = dict(event=event, key=first["key"], viirs=count, passes=passes,
                      first_utc_seconds=first["observed"], last_utc_seconds=latest, public_eligible=public,
                      source=first["source"], extent_m=round(extent, 1), **location(first))
        if decision is not None:
            decision(event, passes, count, viable, bool(first["fixed"]), first["observed"], latest, extent, tier, public)
        sample.add(tier, **detail)
        if not public:
            sample.add("below_public_threshold", **detail)
        if wide >= 800:
            sample.add("wide_footprint", **detail)
    total = sum(tiers.values())
    return {"event_counts_by_tier": dict(tiers), "public_eligible_by_tier": dict(eligible_tiers),
            "viirs_assignment_sha256": assignments.hexdigest(),
            "viirs_assigned": total_viirs, "single_pass_events": singletons,
            "single_pass_event_share": singletons / total if total else None,
            "confirmed_fixed_heat_events": confirmed_events,
            "stationary_heat_event_share": tiers["persistent_stationary_heat"] / total if total else None,
            "stationary_heat_viirs_share": stationary_rows / total_viirs if total_viirs else None}


def churn(db, delivery_label):
    stats = dict(db.execute(f"""
        SELECT COUNT(*) AS clusters, COALESCE(SUM(viirs), 0) AS viirs,
               COALESCE(SUM(CASE WHEN utc_event <> {delivery_label} THEN viirs ELSE 0 END), 0) AS renamed_viirs
        FROM clusters
    """).fetchone())
    groups = defaultdict(dict)
    bucket = "strftime('%Y-%m', observed, 'unixepoch') || '/' || coalesce(state, 'unknown')"
    for row in db.execute(f"""
        SELECT {bucket} AS bucket, sum(viirs) AS viirs,
               sum(CASE WHEN utc_event <> {delivery_label} THEN viirs ELSE 0 END) AS renamed_viirs
        FROM clusters GROUP BY 1
    """):
        groups[row["bucket"]].update(viirs=row["viirs"], renamed_viirs=row["renamed_viirs"],
                                     renamed_viirs_share=row["renamed_viirs"] / row["viirs"])
    for before, after, name in (("utc_event", delivery_label, "utc_events_split"),
                                (delivery_label, "utc_event", "delivery_events_combining_utc_events")):
        db.execute(f"""
            CREATE TEMP TABLE diverged AS
            SELECT {before} AS event FROM clusters GROUP BY {before} HAVING count(DISTINCT {after}) > 1
        """)
        stats[name] = db.execute("SELECT count(*) FROM diverged").fetchone()[0]
        for row in db.execute(f"""
            SELECT {bucket} AS bucket, count(DISTINCT {before}) AS amount
            FROM diverged JOIN clusters ON {before} = diverged.event GROUP BY 1
        """):
            groups[row["bucket"]][name] = row["amount"]
        db.execute("DROP TABLE diverged")
    stats["renamed_viirs_share"] = stats["renamed_viirs"] / stats["viirs"] if stats["viirs"] else None
    return stats, dict(groups)


def replay(root, manifest, db, configs, arrival, delay_every, delay_hours,
           replace_every, replacement_hours, max_pass_rows, sample_size, *, sealed=False, review=None, ledger=None,
           arrival_clock="provider"):
    input_stats = import_features(db, root, manifest, arrival, delay_every, delay_hours, replace_every, replacement_hours,
                                  arrival_clock)
    for config in configs:
        params = validate_config(config)
        stats = Counter(pass_keys=0, inferred_pass_keys=0, inventory_pass_keys=0, dense_graph_bridges=0,
                        low_confidence_bridges=0, unassigned_low_or_unknown_confidence=0)
        pass_regions = defaultdict(Counter)
        sample = Sample(sample_size)
        threshold = manifest["configuration"]["threshold"]["tree_cover_threshold"]
        cluster(db, params, threshold, stats, sample, max_pass_rows, pass_regions, review is not None or ledger is not None)
        orders = ["utc_event"]
        if arrival:
            orders.append("delivery_event")
        if sealed:
            batches = seal_batches(db)
            orders.append("sealed_event")
        metrics = {}
        for label in orders:
            db.execute(f"CREATE INDEX clusters_{label} ON clusters ({label}, pass_key)")
            review_sample = sample if label == "utc_event" else Sample(sample_size)
            regional = defaultdict(Counter)
            fragments = link(db, params, label, review_sample, regional)
            metrics[label] = {
                **event_metrics(db, params, label, review_sample, regional),
                "fragmentation": fragments,
                "coarse_matches": coarse_matches(db, params, label, review_sample, regional),
                "review_sample": review_sample.rows(),
                "by_region_month": dict(regional),
            }
            db.commit()
        raw, raw_regions = churn(db, "delivery_event") if arrival else (None, None)
        result = {
            "algorithm": ALGORITHM, "input_sha256": manifest["content_sha256"], "input": input_stats,
            "selection": manifest.get("selection"),
            "code_sha256": source_hash(Path(__file__), Path(__file__).with_name("parameters.py"),
                                       Path(__file__).resolve().parents[2] / "services/geo-worker/tracking_geometry.py"),
            "parameter_set": config, "tree_cover_threshold": manifest["configuration"]["threshold"],
            "pass_statistics": dict(stats), "pass_statistics_by_region_month": dict(pass_regions), "metrics": metrics,
            "id_churn": raw, "id_churn_by_region_month": raw_regions,
            "delivery_scenario": {"delay_every": delay_every, "delay_hours": delay_hours,
                                  "replace_every": replace_every, "replacement_hours": replacement_hours} if arrival else None,
        }
        if arrival and arrival_clock != "provider":
            result["delivery_scenario"]["arrival_clock"] = arrival_clock
            result["delivery_scenario"]["acquisition_lag_hours"] = ACQUISITION_DELIVERY_LAG_SECONDS / 3600
        if sealed:
            result["sealed_batches"] = batches
            result["sealed_churn"], result["sealed_churn_by_region_month"] = churn(db, "sealed_event")
            result["seal_scenario"] = {"pass_grace_hours": PASS_GRACE_SECONDS / 3600, "buffer_hours": BUFFER_SECONDS / 3600}
        if review:
            review(db, result)
        if ledger:
            result["identity_revision"] = ledger(db, result)
        yield result


def load_manifest(root):
    manifest = read_json(root / "manifest.json")
    if manifest["format"] != FORMAT_VERSION or manifest["content_sha256"] != digest([
        (day["day"], day["rows"], day["sha256"]) for day in manifest["days"]
    ]):
        raise ValueError("Invalid feature manifest")
    return manifest
