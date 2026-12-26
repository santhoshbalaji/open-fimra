"""Find the later passes with hotspots beside a fire that did not join it."""

import math
from dataclasses import replace
from datetime import timedelta

from shapely import box, to_wkb

from fire_event_state import passes_with_fire, subsequent_passes
from fire_link_geometry import SAME_PASS
from pixel_footprints import pixel_footprint
from publication_rows import satellite_name
from tracking_geometry import projected

# The widest VIIRS pixel is about 800 m, so half a pixel is well inside this margin.
PIXEL_MARGIN_M = 1000

# Read only the area around each fire, through the point index of the months that matter.
NEARBY = """
    SELECT r.request, d.*, e.footprint
    FROM unnest(%(requests)s::bigint[], %(starts)s::timestamptz[], %(ends)s::timestamptz[], %(areas)s::bytea[])
        AS r(request, start_at, end_at, area)
    CROSS JOIN LATERAL (
        SELECT d.id, d.observed_at, d.satellite, d.product, d.scan_m, d.track_m,
               ST_X(d.geom) AS longitude, ST_Y(d.geom) AS latitude
        FROM detections d
        WHERE d.workspace_id IS NULL AND d.source IN ('firms', 'noaa_nodd') AND d.product LIKE 'VIIRS%%'
          AND d.observed_at >= %(first)s AND d.observed_at <= %(last)s
          -- Written so that the time index is not read once for each fire.
          AND d.observed_at - r.start_at BETWEEN interval '0' AND r.end_at - r.start_at
          AND d.geom && ST_GeomFromWKB(r.area, 4326)
        OFFSET 0
    ) d
    LEFT JOIN LATERAL (
        SELECT ST_AsBinary(e.generated_footprint, 'NDR') AS footprint FROM detection_enrichment e
        WHERE (e.detection_id, e.observed_at) = (d.id, d.observed_at) LIMIT 1
    ) e ON true
"""


def search_area(shapes, metres):
    west, south, east, north = (pick(values) for pick, values in zip(
        (min, min, max, max), zip(*(shape.bounds for shape in shapes))))
    lat = metres / 110_500
    lon = metres / (111_300 * math.cos(math.radians(min(85, max(abs(south), abs(north)) + lat))))
    return box(west - lon, south - lat, east + lon, north + lat)


def pixel_shape(row):
    shape = projected(row["footprint"])
    if shape is None:
        nominal, _ = pixel_footprint(row["longitude"], row["latitude"], "VIIRS", row["product"],
                                     row["scan_m"], row["track_m"], None)
        shape = projected(to_wkb(nominal))
    return shape


def beside(row, footprints, parameters):
    """Use the distance rule that joins a hotspot to a fire, measured from each of its clusters."""
    pixel = pixel_shape(row)
    for seen_at, shape in footprints:
        hours = (row["observed_at"] - seen_at) / timedelta(hours=1)
        reach = min(parameters["cap_radius_m"],
                    parameters["geolocation_allowance_m"] + parameters["spread_m_per_hour"] * max(hours, 0))
        if shape.distance(pixel) <= reach:
            return True
    return False


def mark_beside(db, clusters, windows, passes, parameters, as_of):
    """Replace the status of each later pass that has hotspots within the linking distance.

    A hotspot can lie that near a fire without joining it, for example when two fires are
    equally possible. Such a pass must not count as a pass without a hotspot.
    """
    open_passes = {}
    for key, rows in passes.items():
        if key not in windows:
            continue
        known = passes_with_fire(rows, clusters[key])
        later = [p for p in subsequent_passes(rows, known, windows[key][0], as_of)
                 if p.status == "observed_with_no_fire_detected"]
        if later:
            open_passes[key] = later
    if not open_passes:
        return
    keys = list(open_passes)
    starts = [min(p.starts_at for p in open_passes[key]) - SAME_PASS for key in keys]
    ends = [max(p.ends_at for p in open_passes[key]) + SAME_PASS for key in keys]
    margin = parameters["cap_radius_m"] + PIXEL_MARGIN_M
    params = dict(requests=list(range(len(keys))), starts=starts, ends=ends, first=min(starts), last=max(ends),
                  areas=[search_area([row["shape"] for row in clusters[key]], margin).wkb for key in keys])
    found, footprints = {key: set() for key in keys}, {}
    with db.cursor("fire_beside") as cursor:
        cursor.itersize = 2000
        for row in cursor.execute(NEARBY, params):
            key = keys[row["request"]]
            hits = [p.pass_id for p in open_passes[key] if p.pass_id not in found[key]
                    and p.satellite == satellite_name((row["satellite"] or "Unknown").strip())
                    and p.starts_at - SAME_PASS <= row["observed_at"] <= p.ends_at + SAME_PASS]
            if not hits:
                continue
            if key not in footprints:
                footprints[key] = [(c["link_at"], projected(c["footprint"])) for c in clusters[key]]
            if beside(row, footprints[key], parameters):
                found[key].update(hits)
    for key, ids in found.items():
        if ids:
            passes[key] = [replace(p, status="hotspots_beside") if p.pass_id in ids else p for p in passes[key]]
