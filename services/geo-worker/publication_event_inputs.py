"""Indexed input queries for the event catalogue's repeatable-read snapshot."""

import os
from datetime import datetime
from itertools import islice

from publication_areas import IST, bounds, current_season


BATCH = 256
DEFAULT_EVENT_SCOPE = "all"
ELIGIBILITY = """jsonb_build_object(
    'lineage_state', r.summary->'lineage_state', 'tier', r.summary->'tier',
    'stationary_heat', r.summary->'stationary_heat', 'viirs_count', r.summary->'viirs_count',
    'tree_cover_count', r.summary->'tree_cover_count', 'first_seen', r.summary->'first_seen',
    'last_seen', r.summary->'last_seen')"""
LISTING_FIELDS = """jsonb_build_object(
    'tier', r.summary->'tier', 'first_seen', r.summary->'first_seen', 'last_seen', r.summary->'last_seen',
    'status', r.summary->'status', 'viirs_count', r.summary->'viirs_count',
    'state_name', r.summary->'state_name', 'district_name', r.summary->'district_name',
    'state_lgd_code', r.summary->'state_lgd_code', 'district_lgd_code', r.summary->'district_lgd_code')"""


def page_scope(revision):
    return f"""(scope.season_start IS NULL OR {revision}.summary->>'tier' = 'large'
          OR fire_event_seen_at({revision}.summary->>'last_seen') >= scope.season_start)"""


def event_season_start(cutoff, scope):
    if scope == "all":
        return None
    if scope == "season-large":
        first, _ = bounds(current_season(cutoff.astimezone(IST).date()))
        return datetime.combine(first, datetime.min.time(), IST)
    raise ValueError("FIMRA_PUBLISH_EVENT_SCOPE must be 'season-large' or 'all'")


def add_event_scope_argument(parser):
    parser.add_argument("--event-scope", choices=("all", "season-large"),
                        default=os.environ.get("FIMRA_PUBLISH_EVENT_SCOPE", DEFAULT_EVENT_SCOPE),
                        help="limit archive sampling to events in the current page scope")


def current_page_event(event_id):
    # Revisions inherit the current event's scope. Merged IDs serve redirects
    # and do not display weather or detection context.
    return f"""EXISTS (
        SELECT 1 FROM fire_events e
        JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
        CROSS JOIN (SELECT %s::timestamptz AS season_start) scope
        WHERE e.event_id = {event_id} AND e.merged_into IS NULL AND {page_scope('r')}
    )"""


# The prior revision of a merged event can supply a footprint for its redirect.
ALIAS_REVISION = """
FROM fire_event_revisions prior
WHERE e.merged_into IS NOT NULL AND prior.event_id = e.event_id AND prior.revision < e.current_revision
  AND prior.footprint_key IS NOT NULL AND prior.summary->>'lineage_state' = 'current'
  AND ((prior.summary->>'tier' IN ('sighting', 'tracked', 'large')
        AND prior.summary->'stationary_heat' = 'false'::jsonb)
       OR (prior.summary->>'tier' = 'persistent_stationary_heat'
           AND prior.summary->'stationary_heat' = 'true'::jsonb))
  AND (prior.summary->>'viirs_count')::integer > 0
  AND (prior.summary->>'tree_cover_count')::bigint * 2 >= (prior.summary->>'viirs_count')::integer
ORDER BY prior.revision DESC LIMIT 1
"""

SCOPE_ROWS = f"""
SELECT e.event_id, r.sequence, coalesce(CASE WHEN e.merged_into IS NULL THEN {page_scope('r')}
    ELSE (SELECT {page_scope('prior')} {ALIAS_REVISION}) END, false) AS in_scope
FROM fire_events e
JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
CROSS JOIN (SELECT %s::timestamptz AS season_start) scope
WHERE e.event_id = ANY(%s)
"""

CANDIDATE_ROWS = f"""
SELECT e.event_id, e.current_revision AS revision, e.merged_into, e.parameter_version,
       r.sequence, r.reason, {ELIGIBILITY} AS summary, r.footprint_key, r.recorded_at,
       CASE WHEN e.merged_into IS NOT NULL THEN (
           SELECT prior.footprint_key {ALIAS_REVISION}
       ) END AS alias_footprint
FROM fire_events e
JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
WHERE e.event_id = ANY(%s)
ORDER BY e.event_id
"""

TOKEN_ROWS = """
SELECT e.event_id, p.input_digest, p.meteosat IS NOT NULL AS has_meteosat,
       era.summary AS era5_weather, gfs.summary AS gfs_weather
FROM fire_events e
LEFT JOIN fire_event_products p ON (p.event_id, p.revision) = (e.event_id, e.current_revision)
LEFT JOIN fire_event_era5_weather era ON (era.event_id, era.revision) = (e.event_id, e.current_revision)
LEFT JOIN fire_event_weather gfs ON (gfs.event_id, gfs.revision) = (e.event_id, e.current_revision)
WHERE e.event_id = ANY(%s)
"""

RENDER_SUMMARIES = """
SELECT r.event_id, r.summary
FROM fire_events e
JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
WHERE e.event_id = ANY(%s)
"""

RECENT_ROWS = f"""
SELECT r.event_id, r.sequence, {LISTING_FIELDS} AS summary
FROM fire_event_revisions r
CROSS JOIN (SELECT %s::timestamptz AS season_start) scope
WHERE r.summary->>'tier' IN ('sighting', 'tracked', 'large')
  AND fire_event_seen_at(r.summary->>'last_seen') BETWEEN %s AND %s
  AND {page_scope('r')}
"""

REBUILD_RECENT = f"""
SELECT r.event_id, r.sequence, r.footprint_key, {ELIGIBILITY} AS summary
FROM fire_event_revisions r
JOIN fire_events e ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
CROSS JOIN (SELECT %s::timestamptz AS season_start) scope
WHERE e.merged_into IS NULL AND r.summary->>'tier' IN ('sighting', 'tracked', 'large')
  AND fire_event_seen_at(r.summary->>'last_seen') BETWEEN %s AND %s
  AND {page_scope('r')}
ORDER BY r.summary->>'last_seen' DESC, r.event_id
"""

LARGE_ROWS = f"""
SELECT r.event_id, r.sequence, r.footprint_key, {ELIGIBILITY} AS summary,
       r.revision = e.current_revision AND e.merged_into IS NULL AS current
FROM fire_event_revisions r
CROSS JOIN LATERAL (
    SELECT current_revision, merged_into FROM fire_events WHERE event_id = r.event_id OFFSET 0
) e
WHERE r.summary->>'tier' = 'large'
  AND (NOT %s OR (r.revision = e.current_revision AND e.merged_into IS NULL))
ORDER BY r.summary->>'last_seen' DESC NULLS LAST, r.event_id
"""

REBUILD_IDS = "SELECT event_id FROM fire_events WHERE event_id > %s ORDER BY event_id LIMIT %s"

DEPENDENT_ALIASES = """
WITH RECURSIVE affected(event_id) AS (
    SELECT unnest(%s::text[])
    UNION
    SELECT e.event_id FROM affected a CROSS JOIN LATERAL (
        SELECT event_id FROM fire_events WHERE merged_into = a.event_id AND merged_into IS NOT NULL OFFSET 0
    ) e
)
SELECT event_id FROM affected
"""

MERGE_TARGETS = """
WITH RECURSIVE edges(event_id, merged_into) AS (
    SELECT event_id, merged_into FROM fire_events WHERE event_id = ANY(%s) AND merged_into IS NOT NULL
    UNION
    SELECT e.event_id, e.merged_into FROM edges a JOIN fire_events e ON e.event_id = a.merged_into
    WHERE e.merged_into IS NOT NULL
)
SELECT event_id, merged_into FROM edges
"""

EVENT_CHANGES = """
SELECT event_id FROM fire_event_publication_changes WHERE writer > %s::text::xid8
UNION ALL
SELECT event_id FROM fire_event_publication_changes WHERE writer = ANY(%s::text[]::xid8[])
"""

CONTEXT_CHANGES = """
WITH changed AS (
    SELECT detection_id, observed_at FROM fire_context_publication_changes
    WHERE writer > %s::text::xid8 AND reference_version IN ('', %s)
    UNION ALL
    SELECT detection_id, observed_at FROM fire_context_publication_changes
    WHERE writer = ANY(%s::text[]::xid8[]) AND reference_version IN ('', %s)
)
SELECT m.event_id FROM changed c
CROSS JOIN LATERAL (
    SELECT m.event_id FROM fire_event_members m
    WHERE (m.detection_id, m.observed_at) = (c.detection_id, c.observed_at) OFFSET 0
) m
"""

WATERMARK = """
WITH bound AS (
    SELECT greatest(floor, %s::text::xid8,
        (SELECT writer FROM fire_event_publication_changes ORDER BY writer DESC LIMIT 1),
        (SELECT writer FROM fire_context_publication_changes ORDER BY writer DESC LIMIT 1)) AS seen,
        floor
    FROM fire_publication_marker_retention
)
SELECT floor::text, seen::text, ARRAY(SELECT x::text FROM pg_snapshot_xip(pg_current_snapshot()) AS x
                         WHERE x <= seen ORDER BY x) AS pending FROM bound
"""


def oldest_writer(watermark):
    seen, pending = watermark
    return min(int(seen), min(map(int, pending), default=int(seen)))


def read_changes(db, previous, context_version):
    # A sequence or timestamp can advance past a writer that has yet to commit.
    # Query the newer writer IDs and the ones the previous snapshot still had
    # in progress. Save only IDs through the highest visible marker so unrelated
    # transactions do not advance an idle catalogue's state.
    seen = previous[0] if previous else "0"
    mark = db.execute(WATERMARK, (seen,)).fetchone()
    watermark = [mark["seen"], mark["pending"]]
    dirty = set()
    if previous and oldest_writer(previous) < int(mark["floor"]):
        return dirty, watermark, mark["floor"]
    if previous:
        dirty.update(row["event_id"] for row in db.execute(EVENT_CHANGES, previous))
        if context_version:
            seen, pending = previous
            dirty.update(row["event_id"] for row in db.execute(
                CONTEXT_CHANGES, (seen, context_version, pending, context_version)))
    return dirty, watermark, None


def batches(items):
    iterator = iter(items)
    while page := list(islice(iterator, BATCH)):
        yield page
