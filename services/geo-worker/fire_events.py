"""Reconcile sealed Fire Map groups into the authoritative event ledger."""

import argparse
import logging
import math
import os
import time
from collections import Counter, defaultdict
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from itertools import pairwise

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from shapely import from_wkb

from fire_beside import mark_beside
from fire_clusters import (BACKFILL_PAUSE, DAY, LIVE_GRACE, LIVE_INTERVAL, VERSION, transaction_settings,
                           use_backfill_timeout, utc_days)
from fire_event_products import (adjacent_progression_days, afternoon, coverage_metrics, daily_progression_passes,
                                 derive_products, ordered_outlines, save_products, update_coverage)
from fire_event_state import (STATUS_HORIZON, STATUS_INTERVAL, allocation, digest, event_attributes, event_status,
                              identity_claims, passes_with_fire, revision_fields, subsequent_passes)
from fire_link_geometry import pass_starts
from fire_links import parameters_for
from fire_pass_evidence import expected_passes_batch, nodd_window, point_inventory
from fire_pass_sky import FIRE_KEY, METHOD as SKY_METHOD, SATELLITES as SKY_SATELLITES
from fire_pass_sky import collect_due, configured_method, lookup_requests
from orbit_prediction import INDIA
from publication_rows import as_datetime, satellite_name
from tracking_observations import INVENTORY, Inventory, pass_identity

LOCK = 21059
BATCH_SIZE = 128
RETRY = timedelta(minutes=2)
VIIRS_SATELLITES = ("NOAA-20", "NOAA-21", "Suomi NPP")
LOGGER = logging.getLogger(__name__)

CURRENT_EVENTS = """
    SELECT e.*, r.summary, r.footprint_key, r.sequence, r.reason, r.changed_fields,
           p.input_digest AS products_digest, p.coverage, p.meteosat IS NOT NULL AS has_meteosat
    FROM fire_events e JOIN fire_event_revisions r
    ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
    LEFT JOIN fire_event_products p ON (p.event_id, p.revision) = (e.event_id, e.current_revision)
"""

# Compare canonical roots and representatives, including a previous root that
# is now an alias. Count each predecessor observation only once.
OVERLAPS = """
    SELECT l.group_key, e.event_id, count(DISTINCT (e.root_id, e.root_at)) AS mass
    FROM fire_provisional_cluster_links l
    JOIN fire_cluster_members m USING (parameter_version, cluster_key)
    CROSS JOIN LATERAL (
        VALUES (m.root_id, m.root_observed_at), (m.detection_id, m.observed_at)
        UNION
        SELECT detection_id, observed_at FROM detection_links
        WHERE (primary_id, primary_observed_at) = (m.root_id, m.root_observed_at)
    ) AS k(id, at)
    CROSS JOIN LATERAL (
        SELECT event_id, root_id, root_at FROM fire_event_members
        WHERE parameter_version = l.parameter_version AND (root_id, root_at) = (k.id, k.at)
        UNION
        SELECT event_id, root_id, root_at FROM fire_event_members
        WHERE parameter_version = l.parameter_version AND (detection_id, observed_at) = (k.id, k.at)
    ) e
    WHERE l.parameter_version = %s AND l.group_key = ANY(%s)
    GROUP BY l.group_key, e.event_id
"""

CONTINUATIONS = """
    SELECT DISTINCT l.group_key
    FROM fire_event_members e
    CROSS JOIN LATERAL (
        VALUES (e.root_id, e.root_at), (e.detection_id, e.observed_at)
        UNION
        SELECT primary_id, primary_observed_at FROM detection_links
        WHERE (detection_id, observed_at) IN ((e.root_id, e.root_at), (e.detection_id, e.observed_at))
    ) AS k(id, at)
    CROSS JOIN LATERAL (
        SELECT cluster_key FROM fire_cluster_members
        WHERE parameter_version = e.parameter_version AND (root_id, root_observed_at) = (k.id, k.at)
        UNION
        SELECT cluster_key FROM fire_cluster_members
        WHERE parameter_version = e.parameter_version AND (detection_id, observed_at) = (k.id, k.at)
    ) m
    JOIN fire_provisional_cluster_links l ON (l.parameter_version, l.cluster_key) = (e.parameter_version, m.cluster_key)
    WHERE e.event_id = ANY(%s)
"""

METEOSAT_TRANSFERS = """
    SELECT DISTINCT l.group_key AS destination, e.group_key AS origin
    FROM fire_provisional_coarse_links l
    JOIN fire_event_meteosat_members m USING (parameter_version, detection_id, observed_at)
    JOIN fire_events e USING (parameter_version, event_id)
    WHERE l.parameter_version = %s AND l.group_key = ANY(%s)
      AND l.instrument = 'SEVIRI' AND l.outcome = 'attached' AND e.group_key <> l.group_key
"""


def neighborhood(db, version, seeds):
    """Close over both directions before making any merge or split decisions."""
    keys, pending, prior, overlaps = set(), set(seeds), {}, defaultdict(Counter)
    transfers = set()
    while pending:
        batch = sorted(pending)
        keys.update(batch)
        for row in db.execute(OVERLAPS, (version, batch)):
            overlaps[row["event_id"]][row["group_key"]] = row["mass"]
        events = db.execute(CURRENT_EVENTS + """
            WHERE e.parameter_version = %s AND (e.group_key = ANY(%s) OR e.event_id = ANY(%s))
        """, (version, batch, sorted(overlaps.keys() - prior.keys())))
        added = {row["event_id"]: row for row in events if row["event_id"] not in prior}
        prior.update(added)
        pending = {row["group_key"] for row in added.values()} - keys
        if added:
            pending.update(row["group_key"] for row in db.execute(CONTINUATIONS, (sorted(added),))
                           if row["group_key"] not in keys)
        for row in db.execute(METEOSAT_TRANSFERS, (version, batch)):
            transfers.add((row["origin"], row["destination"]))
            if row["origin"] not in keys:
                pending.add(row["origin"])
    groups = {row["group_key"]: row for row in db.execute("""
        SELECT * FROM fire_provisional_groups WHERE parameter_version = %s AND group_key = ANY(%s)
    """, (version, sorted(keys)))}
    return keys, prior, groups, overlaps, transfers


def scope_days(prior, groups, parameters):
    times = [(g["first_observed_at"], g["last_observed_at"]) for g in groups.values()]
    times.extend((datetime.fromisoformat(e["summary"]["first_seen"]), datetime.fromisoformat(e["summary"]["last_seen"]))
                 for e in prior.values())
    hours = max(parameters["maximum_gap_hours"], parameters["coarse_match_hours"],
                parameters["meteosat_match_hours"])
    halo = timedelta(hours=hours + 3)
    return {day for first, last in times for day in utc_days((first - halo).date(), (last + halo).date() + DAY)}


def link_checkpoints(db, version, days):
    rows = db.execute("""
        SELECT d.day, i.revision::text AS input_revision, l.viirs_revision::text AS linked_revision,
               l.needs_link, l.coarse_token, l.day IS NOT NULL AS linked
        FROM unnest(%s::date[]) d(day)
        LEFT JOIN fire_link_input_days i ON (i.parameter_version, i.day) = (%s, d.day)
        LEFT JOIN fire_link_days l ON (l.parameter_version, l.day) = (%s, d.day)
        ORDER BY d.day
    """, (sorted(days), version, version))
    return {row["day"]: row for row in rows}


def affected_components(keys, prior, overlaps, transfers):
    """Keep unrelated groups moving when one correction still has upstream work."""
    by_group, by_event = defaultdict(set), defaultdict(set)
    for event_id, old in prior.items():
        by_event[event_id].update(overlaps[event_id])
        if old["group_key"] is not None:
            by_event[event_id].add(old["group_key"])
        for key in by_event[event_id]:
            by_group[key].add(event_id)
    by_transfer = defaultdict(set)
    for origin, destination in transfers:
        by_transfer[origin].add(destination)
        by_transfer[destination].add(origin)
    remaining = set(keys)
    while remaining:
        pending, groups, events = {remaining.pop()}, set(), set()
        while pending:
            key = pending.pop()
            groups.add(key)
            pending.update(by_transfer[key] - groups)
            neighbors = by_group[key] - events
            events.update(neighbors)
            for event_id in neighbors:
                pending.update(by_event[event_id] - groups)
        remaining.difference_update(groups)
        yield groups, events


def share_pass_keys(rows, when):
    """Give all records of one satellite pass the pass key of the first record."""
    starts = pass_starts((row["satellite"], row[when]) for row in rows)
    keys = {}
    for row in sorted(rows, key=lambda row: (row[when], row["pass_key"])):
        row["pass_key"] = keys.setdefault((row["satellite"], starts[row["satellite"], row[when]]), row["pass_key"])


def load_evidence(db, version, groups):
    clusters, members, coarse = defaultdict(list), defaultdict(list), defaultdict(list)
    params = (version, sorted(groups))
    for row in db.execute("""
        SELECT l.group_key, l.cluster_key, l.observed_at AS link_at, l.pass_key, c.satellite, c.footprint_methods,
               ST_AsBinary(c.footprint, 'NDR') AS footprint,
               ST_AsBinary(ST_PointOnSurface(c.footprint), 'NDR') AS location,
               c.state_lgd_code, c.state_name, c.district_lgd_code, c.district_name
        FROM fire_provisional_cluster_links l JOIN fire_pass_clusters c USING (parameter_version, cluster_key)
        WHERE l.parameter_version = %s AND l.group_key = ANY(%s) AND c.sealed
          AND (l.pass_key, l.observed_at) = (c.pass_key, c.link_observed_at)
        ORDER BY l.group_key, l.observed_at, l.cluster_key
    """, params):
        row["shape"] = from_wkb(row["footprint"])
        clusters[row["group_key"]].append(row)
    shared = {}
    for rows in clusters.values():
        share_pass_keys(rows, "link_at")
        shared.update((row["cluster_key"], row["pass_key"]) for row in rows)
    for row in db.execute("""
        SELECT l.group_key, l.cluster_key, m.root_id, m.root_observed_at AS root_at, m.detection_id, m.observed_at,
               l.pass_key, 'VIIRS' AS instrument, c.satellite, d.source, d.product, d.source_key,
               d.frp_mw, d.scan_m, d.track_m, d.day_night
        FROM fire_provisional_cluster_links l
        JOIN fire_pass_clusters c USING (parameter_version, cluster_key)
        JOIN fire_cluster_members m USING (parameter_version, cluster_key)
        JOIN LATERAL (
            SELECT source, product, source_key, frp_mw, scan_m, track_m, day_night FROM detections
            WHERE (id, observed_at) = (m.detection_id, m.observed_at) AND workspace_id IS NULL LIMIT 1
        ) d ON true
        WHERE l.parameter_version = %s AND l.group_key = ANY(%s)
        ORDER BY l.group_key, m.root_observed_at, m.root_id
    """, params):
        row["pass_key"] = shared.get(row["cluster_key"], row["pass_key"])
        members[row["group_key"]].append(row)
    attached = db.execute("""
        SELECT l.group_key, l.detection_id, l.instrument, l.observed_at,
               d.satellite, d.source, d.product, d.source_key, d.frp_mw,
               coalesce(d.raw->>'granule_id', d.raw->>'granule') AS granule,
               ST_X(d.geom) AS longitude, ST_Y(d.geom) AS latitude
        FROM fire_provisional_coarse_links l JOIN LATERAL (
            SELECT satellite, source, product, source_key, frp_mw, raw, geom FROM detections
            WHERE (id, observed_at) = (l.detection_id, l.observed_at) AND workspace_id IS NULL LIMIT 1
        ) d ON true
        WHERE l.parameter_version = %s AND l.group_key = ANY(%s) AND l.outcome = 'attached'
          AND (l.instrument <> 'SEVIRI' OR
               (d.source, d.product, d.satellite) = ('lsasaf', 'SEVIRI_IODC_FRP', 'Meteosat-9'))
        ORDER BY l.observed_at, l.observation_key
    """, params).fetchall()
    if attached:
        days = sorted({row["observed_at"].date() for row in attached if row["instrument"] != "SEVIRI"})
        passes = {item["id"]: item for day in days
                  for item in db.execute(INVENTORY, (as_datetime(day), as_datetime(day + DAY)))}
        inventory = Inventory(passes.values())
        for row in attached:
            if row["instrument"] != "SEVIRI":
                row["satellite"] = satellite_name((row["satellite"] or "Unknown").strip())
                row["pass_key"], _, _ = pass_identity(row["satellite"], row["instrument"], row["observed_at"],
                                                      row["granule"], row["longitude"], row["latitude"], inventory)
            coarse[row["group_key"]].append(row)
        for rows in coarse.values():
            share_pass_keys([row for row in rows if row["instrument"] != "SEVIRI"], "observed_at")
    return clusters, members, coarse


def coverage_window(clusters, members, as_of):
    latest = max(members, key=lambda row: (row["observed_at"], row["pass_key"]))
    last_seen = latest["observed_at"]
    location = from_wkb(next(row["location"] for row in clusters if row["pass_key"] == latest["pass_key"]))
    return last_seen, min(last_seen + STATUS_HORIZON, as_of), location


def preload_passes(db, windows, as_of, pass_outlines):
    requests = {key: (start, end, point) for key, (start, end, point) in windows.items()
                if end > start and INDIA.covers(point)}
    satellites = dict.fromkeys(requests, VIIRS_SATELLITES)
    for key, outlines in pass_outlines.items():
        daily = daily_progression_passes(outlines)
        if len(daily) < 3:
            continue
        for earlier, later in pairwise(daily):
            if not adjacent_progression_days(earlier, later):
                break
            point = earlier.shape.representative_point()
            if not INDIA.covers(point):
                break
            gap = key, earlier.pass_key, later.pass_key
            requests[gap] = earlier.observed_at, later.observed_at, point
            satellites[gap] = {earlier.satellite, later.satellite}
    inventory = point_inventory(db, requests, sorted({sat for names in satellites.values() for sat in names}))
    for key, rows in inventory.items():
        inventory[key] = [row for row in rows if row["satellite"] in satellites[key]]
    return expected_passes_batch(db, requests, as_of, inventory=inventory)


def sky_granules(p):
    instant = p.starts_at + (p.ends_at - p.starts_at) / 2
    windows = {}
    for delivery in p.deliveries:
        for key in delivery.granule_keys:
            match, window = FIRE_KEY.fullmatch(key), nodd_window(key)
            if match and match[2] == SKY_SATELLITES[p.satellite] and window:
                windows[window] = max(key, windows.get(window, ""))
    candidates = [(max(start - instant, instant - end, timedelta(0)), key)
                  for (start, end), key in windows.items()]
    # Include neighbours for uncertainty in the orbit prediction.
    return tuple(key for _, key in sorted(candidates)[:3])


def apply_sky_evidence(db, groups, clusters, windows, passes, as_of):
    approved = configured_method(db)
    collect = os.getenv("FIMRA_FIRE_SKY_COLLECT") == "1"
    if not approved and not collect:
        return None
    requests = {}
    locations = {}
    for key, group in groups.items():
        if group["tier"] not in {"tracked", "large"} or key not in passes:
            continue
        last_seen, _, point = windows[key]
        opportunities = subsequent_passes(passes[key], passes_with_fire(passes[key], clusters[key]), last_seen, as_of)
        for p in opportunities:
            if p.satellite not in SKY_SATELLITES or p.status != "observed_with_no_fire_detected":
                continue
            location = p.pass_id, point.x, point.y
            locations[key, p.pass_id] = location
            granules = sky_granules(p) if collect and p.due_at > as_of - timedelta(hours=12) else ()
            requests[location] = p.starts_at, granules
    evidence = lookup_requests(db, requests, as_of, collect=collect, approved=approved)
    for key in groups:
        for index, p in enumerate(passes.get(key, ())):
            if row := evidence.get(locations.get((key, p.pass_id))):
                passes[key][index] = replace(p, cloud=row["sky"], sky_receipt=(
                    row["product"], row["evidence_key"], row["received_at"],
                ))
    return approved


def coverage(clusters, window, passes, as_of, sky_method=None):
    last_seen, cutoff, _ = window
    known_passes = passes_with_fire(passes, clusters)
    status = event_status(passes, known_passes, last_seen, as_of)
    counts = coverage_metrics(subsequent_passes(passes, known_passes, last_seen, as_of), cutoff)
    watermark = [{"pass_id": p.pass_id, "due_at": p.due_at.isoformat(), "confidence": p.confidence,
                  "state": p.status, "receipts": [[d.product.name, d.evidence.kind, d.evidence.key,
                                                  d.first_received_at.isoformat()]
                                                 for d in p.deliveries if d.evidence is not None]}
                 for p in passes if p.due_at <= cutoff]
    samples = {p.pass_id: p.sky_receipt for p in passes if p.sky_receipt}
    for row in watermark:
        if receipt := samples.get(row["pass_id"]):
            product, key, received = receipt
            row["sky"] = {"product": product, "key": key, "received_at": received.isoformat(),
                          "method_version": sky_method}
    # Give samples queued at the end of the coverage window one more refresh.
    horizon = last_seen + STATUS_HORIZON + (STATUS_INTERVAL if sky_method else timedelta(0))
    next_status = min(as_of + STATUS_INTERVAL, horizon) if as_of < horizon else None
    return status, next_status, watermark, counts


def progression_gap(passes, clusters, earlier, later, as_of):
    location = earlier.shape.representative_point()
    if not INDIA.covers(location):
        return True
    known_passes = passes_with_fire(passes, clusters)
    return any(p.pass_id not in known_passes and p.confidence == "fresh" and p.status == "data_not_received"
               and p.due_at <= as_of and earlier.observed_at < p.starts_at <= p.ends_at < later.observed_at
               and afternoon(p.starts_at, location.x) for p in passes)


def allocate_groups(db, version, groups, members, choices, prior):
    chosen = dict(choices)
    allocations = {}
    remaining = groups.keys() - chosen.keys()
    if not remaining:
        return chosen, allocations
    first_seen = {key: min(row["observed_at"] for row in members[key]) for key in remaining}
    candidates = {key: allocation(version, key, first_seen[key]) for key in remaining}
    taken = {row["event_id"]: row for row in db.execute(CURRENT_EVENTS + " WHERE e.event_id = ANY(%s)",
                                                      ([event_id for event_id, _ in candidates.values()],))}
    for key in sorted(remaining):
        event_id, allocation_key = candidates[key]
        attempt = 0
        while event_id in taken or event_id in allocations:
            old = taken.get(event_id)
            if (old and old["allocation_key"] == allocation_key and old["group_key"] is None
                    and old["merged_into"] is None):
                # A withdrawn event can return when the same input is restored.
                prior[event_id] = old
                break
            attempt += 1
            event_id, allocation_key = allocation(version, key, first_seen[key], attempt)
            row = db.execute(CURRENT_EVENTS + " WHERE e.event_id = %s", (event_id,)).fetchone()
            if row:
                taken[event_id] = row
        chosen[key] = event_id
        if event_id not in prior:
            allocations[event_id] = allocation_key
    return chosen, allocations


def write_lineage(db, prior, edges):
    successors = sorted({successor for _, successor, _ in edges})
    revisions = {row["event_id"]: (row["revision"], row["sequence"]) for row in db.execute("""
        SELECT r.event_id, r.revision, r.sequence
        FROM fire_events e JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
        WHERE e.event_id = ANY(%s)
    """, (successors,))}
    with db.cursor().copy("""
        COPY fire_event_lineage (predecessor_id, predecessor_revision, predecessor_sequence,
                                 successor_id, successor_revision, successor_sequence, relation) FROM STDIN
    """) as stream:
        for event_id, successor, relation in sorted(edges):
            old = prior[event_id]
            stream.write_row((event_id, old["current_revision"], old["sequence"], successor,
                              *revisions[successor], relation))


def save_membership(db, version, changes, clusters, members):
    for table in ("fire_event_clusters", "fire_event_members"):
        db.execute(f"DELETE FROM {table} WHERE event_id = ANY(%s)", (sorted(changes),))
    with db.cursor().copy("COPY fire_event_clusters (parameter_version, cluster_key, event_id) FROM STDIN") as stream:
        for event_id, group_key in sorted(changes.items()):
            if group_key is not None:
                for row in clusters[group_key]:
                    stream.write_row((version, row["cluster_key"], event_id))
    with db.cursor().copy("COPY fire_event_members FROM STDIN") as stream:
        for event_id, group_key in sorted(changes.items()):
            if group_key is not None:
                for m in members[group_key]:
                    stream.write_row((version, m["root_id"], m["root_at"], m["detection_id"], m["observed_at"], event_id))


def save_meteosat_membership(db, version, changes):
    db.execute("DELETE FROM fire_event_meteosat_members WHERE event_id = ANY(%s)", (sorted(changes),))
    with db.cursor().copy("COPY fire_event_meteosat_members FROM STDIN") as stream:
        for event_id, pixels in sorted(changes.items()):
            for detection_id, observed_at in sorted({(row["detection_id"], row["observed_at"]) for row in pixels}):
                stream.write_row((version, detection_id, observed_at, event_id))


def update_events(db, updates):
    event_ids, group_keys, revisions, redirects, deadlines, memberships = zip(*updates)
    db.execute("""
        UPDATE fire_events e
        SET group_key = u.group_key, current_revision = u.revision, merged_into = u.merged_into,
            next_status_at = u.next_status_at, membership_key = u.membership_key
        FROM unnest(%s::text[], %s::text[], %s::int[], %s::text[], %s::timestamptz[], %s::text[])
            AS u(event_id, group_key, revision, merged_into, next_status_at, membership_key)
        WHERE e.event_id = u.event_id
          AND (e.group_key, e.current_revision, e.merged_into, e.next_status_at, e.membership_key)
              IS DISTINCT FROM (u.group_key, u.revision, u.merged_into, u.next_status_at, u.membership_key)
    """, (list(event_ids), list(group_keys), list(revisions), list(redirects), list(deadlines), list(memberships)))


def reconcile(db, version, parameters, keys, prior, groups, overlaps, link_inputs, evidence, as_of):
    clusters, members, coarse = evidence
    survivors, parts = identity_claims(prior, groups, overlaps)
    chosen, allocations = allocate_groups(db, version, groups, members, survivors, prior)
    group_for = {event_id: key for key, event_id in chosen.items()}
    windows = {key: coverage_window(clusters[key], members[key], as_of) for key in groups}
    pass_outlines = {key: ordered_outlines(clusters[key], members[key])
                     for key in groups if groups[key]["tier"] == "large"}
    passes = preload_passes(db, windows, as_of, pass_outlines)
    mark_beside(db, clusters, windows, passes, parameters, as_of)
    sky_method = apply_sky_evidence(db, groups, clusters, windows, passes, as_of)

    edges, redirects, split_ids, merge_ids = set(), {}, set(), set()
    for event_id, match in parts.items():
        targets = [chosen[key] for key in match]
        if event_id not in group_for:
            redirects[event_id] = targets[0]
            edges.add((event_id, targets[0], "merge"))
            merge_ids.update((event_id, targets[0]))
        if len(targets) > 1:
            edges.update((event_id, target, "split") for target in targets)
            split_ids.update([event_id, *targets])

    footprints, revisions, pass_products, refreshed = {}, [], [], []
    new_events, updates = [], []
    membership_changes = {}
    meteosat_changes = {}
    for event_id in sorted(prior.keys() | group_for.keys()):
        key, old = group_for.get(event_id), prior.get(event_id)
        merge_target = redirects.get(event_id)
        watermark = {"parameter_version": version, "algorithm": "fire-event-v1",
                     "link_days": link_inputs[key if key is not None else old["group_key"]]}
        footprint_key = None
        next_status = None
        membership_key = None
        products, coverage_only = None, False
        meteosat = []
        if key is None:
            summary = {"lineage_state": "merged", "merged_into": merge_target} if merge_target else {
                "lineage_state": "withdrawn"}
        else:
            status, next_status, watermark["delivery_passes"], counts = coverage(
                clusters[key], windows[key], passes.get(key, ()), as_of, sky_method,
            )
            polar = [row for row in coarse[key] if row["instrument"] != "SEVIRI"]
            if groups[key]["tier"] == "large":
                meteosat = [row for row in coarse[key] if row["instrument"] == "SEVIRI"]
            summary, footprint = event_attributes(groups[key], clusters[key], members[key], polar, status)
            products, coverage_only = derive_products(
                summary["tier"], clusters[key], members[key], polar, counts,
                lambda earlier, later: progression_gap(
                    passes.get((key, earlier.pass_key, later.pass_key), ()), clusters[key], earlier, later, as_of,
                ),
                meteosat=meteosat, passes=pass_outlines.get(key),
                previous={"digest": old["products_digest"], "coverage": old["coverage"]}
                if old and old["products_digest"] else None,
            )
            footprint_key = digest(footprint)
            membership_key = digest([[c["cluster_key"] for c in clusters[key]], [
                [m["root_id"], m["root_at"], m["detection_id"], m["observed_at"]] for m in members[key]]])
            if old is None or old["footprint_key"] != footprint_key:
                footprints[footprint_key] = footprint
            watermark.update(group_key=key, membership_hash=membership_key)
        watermark["as_of"] = as_of.isoformat()
        membership_changed = membership_key != (old["membership_key"] if old else None)
        if membership_changed:
            membership_changes[event_id] = key

        lineage_changed = event_id in split_ids or event_id in merge_ids
        fields = revision_fields(old, summary, footprint_key, lineage_changed)
        if old and membership_changed:
            fields = sorted([*fields, "membership"])
        old_products = old["products_digest"] if old else None
        if products is not None and old_products is not None and products[0] != old_products:
            fields = sorted([*fields, "pass_products"])
        # Keep one revision for the passes since the last change to the fire
        # itself, and update it in place as further passes go over.
        coverage_only = coverage_only and set(fields) <= {"status", "pass_products"}
        revision = old["current_revision"] if old else 1
        if fields and coverage_only and old["reason"] == "coverage":
            refreshed.append((event_id, revision, Jsonb(summary["status"]),
                              sorted({*old["changed_fields"], *fields}), Jsonb(watermark), products[0],
                              Jsonb(products[3])))
        elif fields:
            if event_id in merge_ids:
                reason = "merge"
            elif event_id in split_ids:
                reason = "split"
            elif old is None:
                reason = "initial"
            elif coverage_only or ("status" in fields and set(fields) <= {"status", "pass_products"}):
                reason = "coverage"
            elif (key is not None and old["group_key"] is not None and
                  overlaps[event_id][key] == old["summary"]["viirs_count"] < summary["viirs_count"]):
                reason = "late_data"
            else:
                reason = "correction"
            revision = old["current_revision"] + 1 if old else 1
            revisions.append((event_id, revision, Jsonb(summary), footprint_key, fields, reason, Jsonb(watermark)))
        if products is not None and (revision != (old or {}).get("current_revision") or old_products is None):
            pass_products.append((event_id, revision, products))
        if meteosat or (old and old["has_meteosat"]):
            meteosat_changes[event_id] = meteosat
        if event_id in allocations:
            new_events.append((event_id, version, allocations[event_id], key, revision, next_status, membership_key))
        else:
            updates.append((event_id, key, revision, merge_target, next_status, membership_key))

    # Release changing group keys before claiming them, including when two
    # predecessor groups exchange keys. No observer sees these intermediate writes.
    changing = [event_id for event_id, row in prior.items()
                if row["group_key"] is not None and row["group_key"] != group_for.get(event_id)]
    if changing:
        db.execute("UPDATE fire_events SET group_key = NULL, next_status_at = NULL WHERE event_id = ANY(%s)", (changing,))
    if new_events:
        with db.cursor().copy("""
            COPY fire_events (event_id, parameter_version, allocation_key, group_key, current_revision,
                              next_status_at, membership_key) FROM STDIN
        """) as stream:
            for row in new_events:
                stream.write_row(row)
    if footprints:
        db.execute("""
            INSERT INTO fire_event_footprints
            SELECT key, ST_GeomFromEWKB(decode(footprint, 'hex'))
            FROM unnest(%s::text[], %s::text[]) AS f(key, footprint)
            ON CONFLICT DO NOTHING
        """, (list(footprints), list(footprints.values())))
    if revisions:
        # The stream follows event ID order, which also orders the revision sequence.
        with db.cursor().copy("""
            COPY fire_event_revisions (event_id, revision, summary, footprint_key, changed_fields,
                                       reason, input_watermark) FROM STDIN
        """) as stream:
            for row in revisions:
                stream.write_row(row)
    if pass_products:
        save_products(db, pass_products)
    if refreshed:
        update_coverage(db, refreshed)
    if updates:
        update_events(db, updates)
    if membership_changes:
        save_membership(db, version, membership_changes, clusters, members)
    if meteosat_changes:
        save_meteosat_membership(db, version, meteosat_changes)
    if edges:
        write_lineage(db, prior, edges)
    db.execute("DELETE FROM fire_event_dirty_groups WHERE parameter_version = %s AND group_key = ANY(%s)",
               (version, sorted(keys)))
    return len(revisions) + len(refreshed)


def enqueue_status(db, version, as_of):
    db.execute("""
        INSERT INTO fire_event_dirty_groups (parameter_version, group_key)
        SELECT e.parameter_version, e.group_key FROM fire_events e
        WHERE parameter_version = %s AND next_status_at <= %s
          AND NOT EXISTS (SELECT FROM fire_event_dirty_groups q
                          WHERE (q.parameter_version, q.group_key) = (e.parameter_version, e.group_key))
        ORDER BY next_status_at, group_key LIMIT %s ON CONFLICT DO NOTHING
    """, (version, as_of, BATCH_SIZE))


def drain_batch(db, version, parameters, as_of, *, reverse=False):
    direction = "DESC" if reverse else "ASC"
    seeds = {row["group_key"] for row in db.execute(f"""
        SELECT group_key FROM fire_event_dirty_groups WHERE parameter_version = %s AND ready_at <= %s
        ORDER BY ready_at {direction}, group_key {direction} LIMIT %s
    """, (version, as_of, BATCH_SIZE))}
    if not seeds:
        return False
    keys, prior, groups, overlaps, transfers = neighborhood(db, version, seeds)
    checkpoints = link_checkpoints(db, version, scope_days(prior, groups, parameters))
    evidence = load_evidence(db, version, groups)
    clusters, members, _ = evidence
    linked = {row["group_key"]: row["clusters"] for row in db.execute("""
        SELECT group_key, count(*) AS clusters FROM fire_provisional_cluster_links
        WHERE parameter_version = %s AND group_key = ANY(%s) GROUP BY group_key
    """, (version, sorted(groups)))}
    claimed = {key for matches in overlaps.values() for key in matches}
    ready, ready_ids, link_inputs, deferred = set(), set(), {}, defaultdict(set)
    for component, ids in affected_components(keys, prior, overlaps, transfers):
        current = {key: groups[key] for key in component & groups.keys()}
        day_rows = [checkpoints[day] for day in sorted(scope_days({i: prior[i] for i in ids}, current, parameters))]
        pending = any(row["input_revision"] != row["linked_revision"] or row["needs_link"]
                      or (row["linked"] and not row["coarse_token"]) for row in day_rows)
        incomplete = any(len(members[key]) != g["viirs_count"] or len(clusters[key]) != linked.get(key)
                         for key, g in current.items())
        # A new group seals on the complete linked inputs after delivery grace.
        # Existing IDs can reconcile as soon as their linked inputs settle.
        deadline = max((g["last_observed_at"] + LIVE_GRACE for key, g in current.items() if key not in claimed),
                       default=as_of)
        if pending or incomplete or deadline > as_of:
            deferred[max(as_of + RETRY, deadline)].update(seeds & component)
            continue
        watermark = [[row["day"].isoformat(), row["linked_revision"], row["coarse_token"]]
                     for row in day_rows if row["linked"]]
        link_inputs.update(dict.fromkeys(component, watermark))
        ready.update(component)
        ready_ids.update(ids)
    for deadline, component in deferred.items():
        db.execute("""
            UPDATE fire_event_dirty_groups SET ready_at = %s
            WHERE parameter_version = %s AND group_key = ANY(%s)
        """, (deadline, version, sorted(component)))
    if not ready:
        return 0
    return reconcile(db, version, parameters, ready, {key: prior[key] for key in ready_ids},
                     {key: groups[key] for key in ready & groups.keys()},
                     {key: overlaps[key] for key in ready_ids}, link_inputs, evidence, as_of)


def process_batch(db, version, parameters, *, as_of=None):
    with db.transaction():
        transaction_settings(db)
        if not db.execute("SELECT pg_try_advisory_xact_lock(%s) AS ok", (LOCK,)).fetchone()["ok"]:
            return None
        as_of = as_of or db.execute("SELECT transaction_timestamp() AS now").fetchone()["now"]
        enqueue_status(db, version, as_of)
        return drain_batch(db, version, parameters, as_of)


def enqueue_day(db, version, day, *, refresh=False, public_only=False):
    with db.transaction():
        checkpointed = db.execute("""
            INSERT INTO fire_event_backfill_days VALUES (%s, %s) ON CONFLICT DO NOTHING
        """, (version, day)).rowcount
        if not (refresh or checkpointed):
            return 0
        # An existing group owner was reconciled in the same transaction that
        # cleared its queue row. Later link changes enqueue their own work.
        conflict = ("DO UPDATE SET ready_at = excluded.ready_at, generation = excluded.generation"
                    if refresh else "DO NOTHING")
        return db.execute(f"""
            INSERT INTO fire_event_dirty_groups (parameter_version, group_key)
            SELECT g.parameter_version, g.group_key FROM fire_provisional_groups g
            WHERE g.parameter_version = %s AND g.first_observed_at >= %s AND g.first_observed_at < %s
              AND (NOT %s OR g.public_eligible)
              AND (%s OR NOT EXISTS (
                  SELECT FROM fire_events e
                  WHERE (e.parameter_version, e.group_key) = (g.parameter_version, g.group_key)
                  UNION ALL
                  SELECT FROM fire_event_dirty_groups q
                  WHERE (q.parameter_version, q.group_key) = (g.parameter_version, g.group_key)
              ))
            ORDER BY g.group_key ON CONFLICT (parameter_version, group_key) {conflict}
        """, (version, as_datetime(day), as_datetime(day + DAY), public_only, refresh)).rowcount


MISSING_PRODUCTS = """
    SELECT g.parameter_version, g.group_key
    FROM fire_provisional_groups g JOIN fire_events e USING (parameter_version, group_key)
    WHERE g.parameter_version = %s AND g.first_observed_at >= %s AND g.first_observed_at < %s
      AND NOT EXISTS (
          SELECT FROM fire_event_products p WHERE (p.event_id, p.revision) = (e.event_id, e.current_revision)
      )
"""


def enqueue_products_day(db, version, day):
    return db.execute("""
        INSERT INTO fire_event_dirty_groups (parameter_version, group_key)
    """ + MISSING_PRODUCTS + """
        ORDER BY g.group_key ON CONFLICT (parameter_version, group_key) DO NOTHING
    """, (version, as_datetime(day), as_datetime(day + DAY))).rowcount


def connect():
    url = os.getenv("FIMRA_DATABASE_URL")
    if not url:
        raise ValueError("Set the dedicated event worker FIMRA_DATABASE_URL")
    return psycopg.connect(url, row_factory=dict_row, autocommit=True, application_name="fimra-fire-events",
                           connect_timeout=10)


def run_batch(db, version, parameters):
    try:
        return process_batch(db, version, parameters)
    except (psycopg.errors.SerializationFailure, psycopg.errors.DeadlockDetected, psycopg.errors.LockNotAvailable):
        return None


def backfill(db, version, parameters, start, end, pause, *, refresh=False, public_only=False, products_only=False):
    for day in utc_days(start, end):
        seeded = (enqueue_products_day(db, version, day) if products_only
                  else enqueue_day(db, version, day, refresh=refresh, public_only=public_only))
        changed = 0
        while True:
            result = run_batch(db, version, parameters)
            if result is False:
                break
            if result is None:
                time.sleep(pause)
            else:
                changed += result
        if seeded or changed:
            LOGGER.info("Checkpointed UTC day %s (%s revisions)", day, changed)
            time.sleep(pause)
    if products_only:
        missing = db.execute("SELECT EXISTS (" + MISSING_PRODUCTS + ") AS missing",
                             (version, as_datetime(start), as_datetime(end))).fetchone()["missing"]
        if missing:
            raise ValueError("Current event products are pending. Finish the upstream replay and repeat backfill")
        return
    pending = db.execute("""
        SELECT EXISTS (
            SELECT FROM fire_event_dirty_groups q JOIN fire_provisional_groups g USING (parameter_version, group_key)
            WHERE q.parameter_version = %s AND g.first_observed_at >= %s AND g.first_observed_at < %s
              AND g.last_observed_at + %s <= now()
        ) AS pending
    """, (version, as_datetime(start), as_datetime(end), LIVE_GRACE)).fetchone()["pending"]
    if pending:
        raise ValueError("Eligible archive groups are pending. Finish the upstream link replay and repeat backfill")


def watch(version):
    while True:
        try:
            with connect() as db:
                parameters = parameters_for(db, version)
                today = datetime.now(UTC).date()
                for day in utc_days(today - 3 * DAY, today + DAY):
                    enqueue_day(db, version, day)
                for _ in range(8):
                    result = run_batch(db, version, parameters)
                    if result is False or result is None:
                        break
                    if result:
                        LOGGER.info("Committed %s event revisions", result)
                if os.getenv("FIMRA_FIRE_SKY_COLLECT") == "1" and (samples := collect_due(db)):
                    LOGGER.info("Received %s pass sky samples (%s)", samples, SKY_METHOD)
        except psycopg.Error as error:
            LOGGER.error("Event database error (%s)", error.sqlstate or type(error).__name__)
        except ValueError as error:
            LOGGER.error("Event worker paused (%s)", error)
        time.sleep(LIVE_INTERVAL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("watch")
    for mode in ("backfill", "validate"):
        command = commands.add_parser(mode)
        command.add_argument("--from", dest="start", required=True, type=date.fromisoformat)
        command.add_argument("--to", dest="end", required=True, type=date.fromisoformat)
        if mode == "backfill":
            command.add_argument("--pause-seconds", type=float, default=BACKFILL_PAUSE)
            command.add_argument("--refresh", action="store_true",
                                 help="recheck already checkpointed UTC days for late pass evidence")
            command.add_argument("--public-only", action="store_true",
                                 help="with --refresh, recheck only groups that the public Fire Map can show")
            command.add_argument("--products-only", action="store_true",
                                 help="revisit current ledger events whose revision has no pass products")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    version = os.getenv("FIMRA_FIRE_TRACKING_VERSION") or VERSION
    try:
        if args.mode == "watch":
            watch(version)
        else:
            if args.start >= args.end or args.end > datetime.now(UTC).date() + DAY:
                parser.error("Choose a nonempty UTC range through at most the current day")
            use_backfill_timeout()
            with connect() as db:
                parameters = parameters_for(db, version)
                if args.mode == "backfill":
                    if not math.isfinite(args.pause_seconds) or args.pause_seconds < BACKFILL_PAUSE:
                        parser.error(f"Allow at least {BACKFILL_PAUSE} seconds between backfill work units")
                    if args.refresh and args.products_only:
                        parser.error("Choose at most one of --refresh and --products-only")
                    if args.public_only and not args.refresh:
                        parser.error("Use --public-only with --refresh")
                    backfill(db, version, parameters, args.start, args.end, args.pause_seconds,
                             refresh=args.refresh, public_only=args.public_only, products_only=args.products_only)
                else:
                    from validate_fire_events import validate
                    print(validate(db, version, parameters, args.start, args.end))
    except psycopg.Error as error:
        LOGGER.error("Event database error (%s)", error.sqlstate or type(error).__name__)
        return 1
    except ValueError as error:
        LOGGER.error("Event worker stopped (%s)", error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
