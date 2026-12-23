"""Match public map points to exact members of published fire pages."""

from datetime import timedelta

from publication_feed import catalogue_refs
from publication_feed_changes import detail_url
from publication_files import read_json
from publication_formats import parquet_rows

HOTSPOT_EVENTS = "hotspot-events.json"


def large_events(root, catalogue):
    """Name the published fire pages that are large."""
    current = catalogue_refs(root, catalogue)["current"]
    return {event for event, entry in current.items() if len(entry) > 7 and entry[7] and entry[7]["tier"] == "large"}


def hotspot_events(db, root, catalogue, days, cutoff):
    start = cutoff - timedelta(days=7)
    points = {(row["hotspot_id"], row["observed_at"]) for day in days
              for row in parquet_rows(day / "points.geoparquet", ["hotspot_id", "observed_at"])
              if start < row["observed_at"] <= cutoff}
    current = catalogue_refs(root, catalogue)["current"]
    if not points or not current:
        return {}
    rows = db.execute("""
        SELECT m.event_id, m.root_id, m.root_at, r.sequence, d.source_key
        FROM fire_event_members m
        JOIN fire_events e USING (event_id)
        JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
        JOIN detections d ON (d.id, d.observed_at) = (m.detection_id, m.observed_at)
        WHERE m.event_id = ANY(%s) AND m.root_at > %s AND m.root_at <= %s
          AND d.workspace_id IS NULL
    """, (list(current), start, cutoff))
    associations, matches = {}, {}
    for row in rows:
        point, event = str(row["root_id"]), row["event_id"]
        # A deferred dossier may still publish an earlier membership revision.
        sequence, key, *_ = current[event]
        if row["sequence"] != sequence or (point, row["root_at"]) not in points:
            continue
        if event not in associations:
            path = detail_url(key, event).replace("summary.json", "association.json")
            associations[event] = set(read_json(root / path)["source_keys"])
        if row["source_key"] in associations[event]:
            matches.setdefault(point, set()).add(event)
    return {point: next(iter(events)) for point, events in sorted(matches.items()) if len(events) == 1}
