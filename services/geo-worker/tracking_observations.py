"""Canonical observations and pass keys shared with the calibration export."""

import hashlib
import json
import math
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from itertools import groupby

from shapely import Point, from_wkb

from publication_rows import representative_rank, satellite_name

# The keyset walks UTC day ranges on the partitioned input. Limit roots before
# expanding aliases. Follow each alias by its full partitioned detection key.
TRACKING_ROWS = """
WITH roots AS MATERIALIZED (
    SELECT d.id, d.observed_at
    FROM detections d
    WHERE d.observed_at >= %(start)s AND d.observed_at < %(end)s
      AND d.observed_at >= %(after_time)s
      AND (d.observed_at, d.id) > (%(after_time)s, %(after_id)s)
      AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s) {root_filter}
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
       ST_AsBinary({footprint}, 'NDR') AS footprint,
       e.footprint_method, e.footprint_version,
       CASE WHEN (e.reference_version, e.share_method_version) = (%(reference_version)s, %(share_method_version)s)
            THEN e.tree_cover_share END AS tree_cover_share,
       CASE WHEN (e.threshold_version, e.reference_version, e.share_method_version)
                 = (%(version)s, %(reference_version)s, %(share_method_version)s)
            THEN e.in_tree_cover END AS in_tree_cover,
       forest.detection_id IS NOT NULL AS recorded_forest,
       steady.detection_id IS NOT NULL AS steady_heat,
       CASE WHEN %(fixed)s THEN fixed_heat_cell(d.geom) END AS heat_cell,
       a.state_lgd_code, a.district_lgd_code, a.state_name, a.district_name
FROM members m
JOIN LATERAL (
    SELECT d.* FROM detections d
    WHERE (d.id, d.observed_at) = (m.id, m.observed_at)
      AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s) AND d.ingested_at <= %(cutoff)s
      AND d.id <= %(high_id)s AND NOT d.xmin::text = ANY(%(in_flight)s)
    LIMIT 1
) d ON true
LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (m.id, m.observed_at)
LEFT JOIN detection_recorded_forest forest ON (forest.detection_id, forest.observed_at) = (m.id, m.observed_at)
LEFT JOIN detection_steady_heat steady ON (steady.detection_id, steady.observed_at) = (m.id, m.observed_at)
{native_join}
LEFT JOIN fire_map_admin_assignments a ON (a.detection_id, a.observed_at, a.source_version)
    = (m.root_id, m.root_time, %(admin)s)
ORDER BY m.root_time, m.root_id, m.id
"""

INVENTORY = """
    SELECT id, satellite, instrument, pass_start, pass_end, ST_AsBinary(bounds, 'NDR') AS bounds,
           element_digest, model
    FROM fire_passes
    WHERE in_region AND confidence = 'fresh'
      AND tstzrange(pass_start, pass_end, '[)') && tstzrange(%s, %s, '[)')
    ORDER BY id
"""


def observation_key(row):
    body = [row["source"], row["source_key"],
            row["observed_at"].astimezone(UTC).isoformat(timespec="microseconds")]
    return hashlib.sha256(json.dumps(body, separators=(",", ":")).encode()).hexdigest()


class Inventory:
    """Use a unique, fresh pass window containing the canonical observation."""

    def __init__(self, records):
        self.by_day = defaultdict(list)
        for record in records:
            start = record["pass_start"]
            end = record["pass_end"]
            bounds = record["bounds"]
            if isinstance(start, str):
                start, end = datetime.fromisoformat(start), datetime.fromisoformat(end)
                bounds = bytes.fromhex(bounds)
            bounds = from_wkb(bounds)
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


def pass_identity(satellite, instrument, instant, granule, longitude, latitude, inventory):
    instant = instant.astimezone(UTC)
    matched = inventory.match(satellite, instrument, instant, longitude, latitude) if inventory else None
    if matched:
        return matched[0], "inventory", matched[1]
    pass_time = instant.replace(minute=instant.minute // 15 * 15, second=0, microsecond=0)
    pass_method = "granule" if granule else "time"
    return f"{satellite}|{instrument}|{pass_method}|{granule or pass_time.isoformat()}", pass_method, None


def observation(root, members, fixed, inventory=None):
    best = min(members, key=lambda row: (row["footprint"] is None, *representative_rank(row)))
    pass_record = min(members, key=lambda row: (not bool(row["granule"]), row["id"]))
    satellite = satellite_name((best["satellite"] or "Unknown").strip())
    instrument = (best["instrument"] or best["product"].split("_", 1)[0]).upper()
    instant = root["observed_at"].astimezone(UTC)
    pass_key, pass_method, pass_end = pass_identity(satellite, instrument, instant, pass_record["granule"],
                                                    root["longitude"], root["latitude"], inventory)
    row = dict(best)
    for name in ("scan_m", "track_m", "frp_mw"):
        if row[name] is not None and not math.isfinite(row[name]):
            row[name] = None
    row.update(
        key=observation_key(root), representative_key=observation_key(best),
        anchor_at=instant,
        root_id=root["id"],
        satellite=satellite, instrument=instrument, pass_method=pass_method,
        pass_key=pass_key, pass_end_at=pass_end,
        fixed_heat=any(tuple(member["heat_cell"] or ()) in fixed for member in members),
    )
    return row


def observation_pages(db, query, start, end, cutoff, mark, sources, threshold, fixed, admin, size):
    params = dict(threshold, start=start, end=end, cutoff=cutoff, admin=admin, sources=sources,
                  fixed=bool(fixed), page_size=size, **mark)
    after = (start, 0)
    while True:
        params["after_time"], params["after_id"] = after
        page = []
        with db.cursor("tracking_observations_page") as cursor:
            cursor.itersize = min(size, 1024)
            cursor.execute(query, params)
            for after, rows in groupby(cursor, key=lambda item: (item["root_time"], item["root_id"])):
                members = list(rows)
                root = next(row for row in members if (row["observed_at"], row["id"]) == after)
                page.append((root, members))
        if not page:
            break
        yield page
        if len(page) < size:
            break
