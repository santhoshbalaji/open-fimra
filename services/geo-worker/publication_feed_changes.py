"""Public projections of the committed Fire Map revision ledger."""

from publication_events import (
    LARGE_HOTSPOTS, SCHEMA as DETAIL_SCHEMA, alias_files, eligible, event_core, in_page_scope, json_bytes, mark_steady, outline,
    public_tier, read_footprints, scoped_footprint,
)
from publication_files import read_json
from publication_rows import SOURCES, utc_text

FEED_SCHEMA = 1
SUMMARY_FIELDS = (
    "tier", "status", "first_seen", "last_seen", "viirs_count", "tree_cover_share",
    "state_name", "district_name", "state_lgd_code", "district_lgd_code",
)

# The ledger writer holds one transaction advisory lock across allocation and
# commit. A repeatable-read snapshot can therefore advance past sequence gaps.
REVISION_ROWS = """
SELECT r.event_id, r.revision, r.sequence, r.reason, r.summary, r.footprint_key, r.recorded_at,
       e.parameter_version, r.input_watermark->>'algorithm' AS algorithm_version,
       CASE WHEN r.reason IN ('split', 'merge') THEN ARRAY(
           SELECT DISTINCT l.successor_id FROM fire_event_lineage l
           WHERE l.predecessor_id = r.event_id AND l.predecessor_revision = r.revision - 1
             AND l.relation = 'split' ORDER BY l.successor_id
       ) ELSE '{}' END AS successors
FROM fire_event_revisions r JOIN fire_events e USING (event_id)
"""
REVISIONS = REVISION_ROWS + """
WHERE r.sequence > %s AND r.sequence <= %s
ORDER BY r.sequence
"""


def detail_url(key, event_id):
    return f"v/{key}/events/{event_id}/summary.json"


def historical_detail(objects, row, shape, steady=None, large=None):
    core = event_core(row)
    if large is not None:
        # An earlier revision takes the public size of the fire today. It never shows the older rule.
        core["tier"] = public_tier(core["tier"], row["event_id"] in large and core["viirs_count"] >= LARGE_HOTSPOTS)
    mark_steady(core, shape, steady)
    data, partial = outline(shape)
    core["footprint"] = {"file": "outline.geojson", "partial": partial} if data else None
    directory = row["event_id"]
    files = {f"{directory}/summary.json": json_bytes(core)}
    if data:
        files[f"{directory}/outline.geojson"] = data
    return objects.add(files), core


def feed_record(row, sequence, key, core, association, current, *, merged_into=None, tombstone=None):
    used = {item["source"] for series in core["frp_by_sensor"].values() for item in series} if core else set()
    return sequence, key, {
        "schema_version": FEED_SCHEMA,
        "sequence": str(sequence),
        "id": row["event_id"],
        "revision": row["revision"],
        "reason": row["reason"],
        "recorded_at": utc_text(row["recorded_at"]),
        "tracking_version": row["parameter_version"],
        "algorithm_version": row["algorithm_version"],
        "sources": [source for source in SOURCES if source in used],
        "merged_into": merged_into,
        "successors": [target for target in row["successors"] if target in current],
        "tombstone": tombstone,
        "summary": {field: core[field] for field in SUMMARY_FIELDS} if core else None,
        "detail": detail_url(key, row["event_id"]),
        "association": association,
    }


def published_detail(root, key, event_id):
    path = detail_url(key, event_id)
    return read_json(root / path), read_json(root / path.replace("summary.json", "association.json"))


def withdrawn_detail(objects, event_id, revision):
    return objects.add({f"{event_id}/summary.json": json_bytes({
        "schema_version": DETAIL_SCHEMA, "id": event_id, "revision": revision, "kind": "withdrawn",
    })})


def farmland_changes(db, root, objects, after, through, known, withdraw, publish, current, aliases):
    """Report the fires that the farmland rule moved or gave back without a new revision.

    A client needs rising sequence numbers. Each record takes a number that no other record
    of this feed uses. Give the records, and the fires that must wait for the next batch.
    """
    used, revised = set(), set()
    for row in db.execute("SELECT sequence, event_id FROM fire_event_revisions WHERE sequence > %s AND sequence <= %s",
                          (after, through)):
        if row["event_id"] in known:
            used.add(row["sequence"])
            revised.add(row["event_id"])
    # The revision of these fires already tells the client.
    ready = sorted((withdraw | {event for event in publish if event in current or event in aliases}) - revised)
    free = (sequence for sequence in range(after + 1, through + 1) if sequence not in used)
    slots = dict(zip(ready, free))
    rows = {row["event_id"]: row for row in db.execute(
        REVISION_ROWS + "WHERE r.revision = e.current_revision AND r.event_id = ANY(%s)", (list(slots),))} if slots else {}
    records = []
    for event_id, sequence in slots.items():
        row = rows.get(event_id)
        if row is None:
            continue
        if event_id in withdraw:
            key = withdrawn_detail(objects, event_id, row["revision"])
            records.append(feed_record(row, sequence, key, None, None, current, tombstone="withdrawn"))
        elif event_id in aliases:
            key, target = objects.key(alias_files(event_id, *aliases[event_id])), aliases[event_id][1]
            records.append(feed_record(row, sequence, key, None, None, current, merged_into=target, tombstone="merged"))
        else:
            key = current[event_id][1]
            core, association = published_detail(root, key, event_id)
            records.append(feed_record({**row, "revision": core["revision"]}, sequence, key, core, association, current))
    done = slots.keys() | revised
    return records, sorted(withdraw - done), sorted(publish - done)


def changes(db, root, objects, after, through, previous, current, aliases, mask, fixed, season_start=None,
            steady=None, moved=(), large=None):
    visible = {}
    with db.cursor("fire_map_event_feed") as cursor:
        cursor.execute(REVISIONS, (after, through))
        while rows := cursor.fetchmany(256):
            known = [row for row in rows if (event_id := row["event_id"]) in previous
                     or event_id in current or event_id in aliases]
            historical = {r["sequence"] for r in known if r["footprint_key"] and eligible(r["summary"])
                          and r["event_id"] not in moved
                          and in_page_scope(r["summary"], season_start)
                          and current.get(r["event_id"], [None])[0] != r["sequence"]}
            keys = {r["footprint_key"] for r in known if r["sequence"] in historical}
            footprints = read_footprints(db, keys) if keys else {}
            for row in known:
                event_id, seq = row["event_id"], row["sequence"]
                if row["summary"].get("lineage_state") == "current" and not in_page_scope(row["summary"], season_start):
                    # A page can age out or fall outside the scope after a
                    # correction. Neither event should produce a tombstone.
                    visible[event_id] = False
                    continue
                key, core, merged_into, tombstone = None, None, None, None
                if event_id in current and current[event_id][0] == seq:
                    key = current[event_id][1]
                    core = read_json(root / detail_url(key, event_id))
                elif seq in historical:
                    shape = scoped_footprint(footprints[row["footprint_key"]], mask, fixed)
                    if shape is not None:
                        key, core = historical_detail(objects, row, shape, steady, large)
                elif row["summary"].get("lineage_state") == "merged" and (alias := aliases.get(event_id)):
                    key = objects.key(alias_files(event_id, *alias))
                    merged_into = alias[1]
                    tombstone = "merged"
                elif (season_start is not None and row["summary"].get("lineage_state") == "merged"
                      and event_id not in moved):
                    # A merge without a public redirect may have a survivor
                    # outside page scope. Do not report it as a withdrawal.
                    visible[event_id] = False
                    continue
                association = None
                if core is not None:
                    visible[event_id] = True
                    if current.get(event_id, [None])[0] == seq:
                        association = read_json(root / detail_url(key, event_id).replace("summary.json", "association.json"))
                elif key is None:
                    if not visible.get(event_id, event_id in previous):
                        continue
                    tombstone = "withdrawn"
                    key = withdrawn_detail(objects, event_id, row["revision"])
                if tombstone:
                    visible[event_id] = False
                yield feed_record(row, seq, key, core, association, current, merged_into=merged_into, tombstone=tombstone)
