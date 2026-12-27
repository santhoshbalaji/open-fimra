"""Durable publication and retention for the static Fire Map event feed."""

import gzip
import heapq
import io
import os
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

from shapely import STRtree, box, transform

from publication_events import LARGE_RULE, EventObjects, GRID_TO_WGS84, catalogue_index, json_bytes
from publication_feed_atom import PATH as ATOM_PATH, SITE, atom_bytes, atom_entries
from publication_feed_changes import FEED_SCHEMA, SUMMARY_FIELDS, changes, detail_url, farmland_changes
from publication_files import digest, read_json, sync
from publication_rows import utc_text

BATCH_ROWS = 512
RETENTION = timedelta(days=30)
FEED = "events/changes"
STATE = ".feed-state.json"
FILES = "changes.ndjson.gz"
AGENCY_EVENTS = "agency-events.ndjson.gz"


def url(key, name):
    return f"v/{key}/{FEED}/{name}"


def fixed_heat_index(sites):
    return STRtree([transform(box(x * 500, y * 500, (x + 1) * 500, (y + 1) * 500),
                              GRID_TO_WGS84.transform, interleaved=False) for x, y in sites])


def catalogue_refs(root, key):
    return read_json(root / "v" / key / "events/.refs.json")


def live_link(root):
    return root / ".publisher/event-feed"


def previous_release(root):
    link = live_link(root)
    return read_json(link / STATE) if link.is_symlink() else None


def batch_files(objects, records, head, after, cutoff, epoch):
    chunk, detail_keys = [], set()
    for sequence, key, record in records:
        chunk.append(json_bytes(record))
        detail_keys.add(key)
        if len(chunk) == BATCH_ROWS:
            batch = save_batch(objects, chunk, detail_keys, head, after, sequence, cutoff, epoch)
            yield batch
            head, after = batch["key"], sequence
            chunk, detail_keys = [], set()
    if chunk:
        yield save_batch(objects, chunk, detail_keys, head, after, sequence, cutoff, epoch)


def save_batch(objects, rows, detail_keys, head, after, sequence, cutoff, epoch):
    meta = {
        "schema_version": FEED_SCHEMA, "epoch": epoch, "published_at": utc_text(cutoff),
        "after": str(after), "through": str(sequence), "records": len(rows), "data": FILES,
        "previous": url(head, "batch.json") if head else None,
    }
    key = objects.add({
        "changes/batch.json": json_bytes(meta),
        f"changes/{FILES}": gzip.compress(b"".join(rows), compresslevel=5, mtime=0),
    })
    return {"key": key, "day": cutoff.date().isoformat(), "epoch": epoch, "through": sequence,
            "details": sorted(detail_keys)}


def checkpoint_events(root, catalogue, cutoff):
    data = io.BytesIO()
    with gzip.GzipFile(fileobj=data, mode="wb", compresslevel=5, mtime=0) as stream:
        for event_id, entry in catalogue["current"].items():
            detail = detail_url(entry[1], event_id)
            core = read_json(root / detail)
            association = read_json(root / detail.replace("summary.json", "association.json"))
            stream.write(json_bytes({
                "schema_version": FEED_SCHEMA, "id": event_id, "revision": core["revision"],
                "recorded_at": association["recorded_at"], "detail": detail, "association": association,
                "summary": {field: core[field] for field in SUMMARY_FIELDS},
            }))
        for event_id, (revision, target) in catalogue["aliases"].items():
            stream.write(json_bytes({
                "schema_version": FEED_SCHEMA, "id": event_id, "revision": revision,
                "recorded_at": utc_text(cutoff), "tombstone": "merged", "merged_into": target,
            }))
        for event_id, revision in catalogue.get("farmland", {}).items():
            # A client with a limited scope keeps the fires that a checkpoint does not name.
            stream.write(json_bytes({
                "schema_version": FEED_SCHEMA, "id": event_id, "revision": revision,
                "recorded_at": utc_text(cutoff), "tombstone": "withdrawn",
            }))
    return data.getvalue()


def build_feed(db, root, catalogue, cutoff, mask, mask_version, sites, limit, steady=None, farmland=None, large=None):
    prior = previous_release(root)
    current = catalogue_refs(root, catalogue)
    policy_inputs = [mask_version, sites, AGENCY_EVENTS]
    if recovery := current.get("marker_recovery"):
        policy_inputs.append(recovery)
    if steady:
        policy_inputs.append(steady.digest)
    if farmland:
        # Clients start again from a checkpoint when the farmland rule goes on or off.
        policy_inputs.append(farmland)
    if large is not None:
        # The size of many fires changes without a new revision, so clients start again here too.
        policy_inputs.append(LARGE_RULE)
    policy = digest(policy_inputs)
    head_sequence = db.execute("SELECT coalesce(max(sequence), 0) AS head FROM fire_event_revisions").fetchone()["head"]
    continuing = prior and (prior["schema_version"] == FEED_SCHEMA and prior["policy"] == policy
                            and prior["cursor"] <= head_sequence)
    cursor = head_sequence
    if (deferred := current.get("deferred_sequence")) is not None:
        # Clients skip revisions at or below their saved cursor. Hold it
        # behind dossiers still queued for publication under this policy.
        cursor = max(prior["cursor"] if continuing else 0, min(cursor, deferred - 1))
    if continuing and cursor - prior["cursor"] > limit:
        # The blocked range can open all at once when an older event is
        # published. Bound the replay work even after the catalogue catches up.
        boundary = db.execute("""
            SELECT sequence FROM fire_event_revisions WHERE sequence > %s AND sequence <= %s
            ORDER BY sequence OFFSET %s LIMIT 1
        """, (prior["cursor"], cursor, limit - 1)).fetchone()
        if boundary:
            cursor = boundary["sequence"]

    # Keep an extra UTC day so the referenced batches age at least 30 full
    # days, including clients that fetched the pointer around midnight.
    day = cutoff.date().isoformat()
    keep_from = (cutoff.date() - RETENTION - timedelta(days=1)).isoformat()
    batches = [batch for batch in prior["batches"] if batch["day"] >= keep_from] if prior else []
    checkpoints = [item for item in prior["checkpoints"] if item["day"] >= keep_from] if prior else []
    epoch = prior["epoch"] if continuing else digest([FEED_SCHEMA, policy, utc_text(cutoff),
                                                       prior["epoch"] if prior else None, cursor])
    floor = max([prior["floor"], *(batch["through"] for batch in prior["batches"]
                                   if batch["epoch"] == epoch and batch["day"] < keep_from)]) if continuing else cursor
    latest = next((batch for batch in reversed(batches) if batch["epoch"] == epoch), None)
    head = latest["key"] if latest else None
    moved = current.get("farmland", {})
    waiting = prior.get("farmland_waiting", [[], []]) if continuing else [[], []]
    with tempfile.TemporaryDirectory(prefix="stage-feed-", dir=root / ".publisher") as stage:
        versions = root / "v"
        objects = EventObjects(versions, Path(stage))
        if farmland and continuing:
            before = current if prior["catalogue"] == catalogue else catalogue_refs(root, prior["catalogue"])
            coming = current["current"].keys() | current["aliases"].keys() | current.get("pending", {}).keys()
            waiting = [sorted((moved.keys() & before["current"].keys()) | (set(waiting[0]) & moved.keys())),
                       sorted((before.get("farmland", {}).keys() | set(waiting[1])) & coming)]
        if continuing and prior["cursor"] < cursor:
            previous_current = (current if prior["catalogue"] == catalogue else catalogue_refs(root, prior["catalogue"]))["current"]
            start = datetime.fromisoformat(current["season_start"]) if "season_start" in current else None
            records = changes(db, root, objects, prior["cursor"], cursor, previous_current, current["current"],
                              current["aliases"], mask, fixed_heat_index(sites), start, steady, moved, large)
            if any(waiting):
                known = previous_current.keys() | current["current"].keys() | current["aliases"].keys()
                flips, *waiting = farmland_changes(db, root, objects, prior["cursor"], cursor, known, *map(set, waiting),
                                                   current["current"], current["aliases"])
                records = heapq.merge(records, flips, key=lambda record: record[0])
            added = list(batch_files(objects, records, head, latest["through"] if latest else floor, cutoff, epoch))
            batches.extend(added)
            if added:
                head = added[-1]["key"]

        # Reuse a valid checkpoint during the bounded scope sweep. Building
        # another one immediately would read every dossier still being retired.
        checkpoint_is_usable = continuing and any(item["epoch"] == epoch for item in checkpoints)
        if not checkpoint_is_usable or ("scope_prune" not in current and checkpoints[-1]["day"] != day):
            manifest = {
                "schema_version": FEED_SCHEMA, "epoch": epoch, "day": day, "cursor": str(cursor),
                "id_index": catalogue_index(root, catalogue), "agency_events": AGENCY_EVENTS,
            }
            if "season_start" in current:
                manifest["scope_limited"] = True
            checkpoint = objects.add({"changes/checkpoint.json": json_bytes(manifest),
                                      f"changes/{AGENCY_EVENTS}": checkpoint_events(root, current, cutoff)})
            checkpoints.append({"key": checkpoint, "day": day, "epoch": epoch, "catalogue": catalogue})
        pointer = {
            "schema_version": FEED_SCHEMA, "epoch": epoch, "cursor": str(cursor), "floor": str(floor),
            "head": url(head, "batch.json") if head else None,
            "checkpoints": [{"day": item["day"], "file": url(item["key"], "checkpoint.json")}
                            for item in checkpoints if item["epoch"] == epoch],
            "atom": ATOM_PATH, "dossier": SITE + "/fires/",
        }
        state = {
            **pointer, "cursor": cursor, "floor": floor, "catalogue": catalogue, "policy": policy,
            "batches": batches, "checkpoints": checkpoints,
        }
        if any(waiting):
            state["farmland_waiting"] = waiting
        entries = atom_entries(db, root, current["current"], cutoff)
        atom = atom_bytes(entries, cutoff.replace(hour=0, minute=0, second=0, microsecond=0))
        release = objects.add({"changes/latest.json": json_bytes(pointer), "changes/summary.atom": atom,
                               f"changes/{STATE}": json_bytes(state)})
        objects.commit()
    return release


def replace_link(path, target):
    if path.is_symlink() and os.readlink(path) == target:
        return
    temporary = path.with_name("." + path.name + ".link")
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(target)
    temporary.replace(path)
    sync(path.parent)


def promote_feed(root, release):
    public = root / FEED
    if release is None:
        if public.is_symlink():
            public.unlink()
            sync(public.parent)
        return
    replace_link(live_link(root), f"../v/{release}/{FEED}")
    replace_link(public, "../.publisher/event-feed")


def retained_feed(root):
    state = previous_release(root)
    if state is None:
        return set(), set()
    release = live_link(root).resolve().parent.parent.name
    keys = {release}
    catalogues = {state["catalogue"]}
    for item in state["checkpoints"]:
        keys.add(item["key"])
        catalogues.add(item["catalogue"])
    for batch in state["batches"]:
        keys.add(batch["key"])
        keys.update(batch["details"])
    return keys, catalogues
