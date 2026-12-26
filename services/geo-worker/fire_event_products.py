"""Revision-bound VIIRS footprints, apparent progression and FRP samples."""

import math
from collections import defaultdict
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from statistics import median

from psycopg.types.json import Jsonb
from pyproj import Geod
from shapely import (MultiPolygon, get_coordinates, length, normalize, points, set_precision,
                     shortest_line, unary_union)
from shapely.geometry.base import BaseGeometry

from fire_clusters import geometry_hex
from fire_event_state import digest
from fire_pass_evidence import coverage_wording, sky_counts
from tracking_geometry import inverse, projected

MIN_NEW_AREA_M2 = 4 * 375**2
MAX_PIXEL_M = 600
MAX_DIRECTION_SPAN = 90
MAX_DAILY_GAP = timedelta(hours=36)
COMPASS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")
GEOD = Geod(ellps="WGS84")


@dataclass(frozen=True)
class Outline:
    pass_key: str
    observed_at: datetime
    satellite: str
    viirs_count: int
    footprint_methods: tuple[str, ...]
    shape: BaseGeometry
    daytime: bool
    pixel_m: float | None
    scan_edge: bool


def outlines(clusters, members):
    by_pass = defaultdict(list)
    for row in members:
        by_pass[row["pass_key"]].append(row)
    shapes = defaultdict(list)
    for row in clusters:
        shapes[row["pass_key"]].append(row)

    for key, components in shapes.items():
        observations = by_pass[key]
        first = min(components, key=lambda row: row["link_at"])
        footprint = unary_union([row["shape"] for row in components])
        if footprint.geom_type == "Polygon":
            footprint = MultiPolygon([footprint])
        methods = tuple(sorted({method for row in components for method in row["footprint_methods"]}))
        dimensions = [row[column] for row in observations for column in ("scan_m", "track_m")]
        known = [size for size in dimensions if size is not None and math.isfinite(size) and size > 0]
        widest = max(known, default=0)
        yield Outline(key, first["link_at"], first["satellite"], len(observations), methods,
                      normalize(footprint), all(row["day_night"] == "D" for row in observations),
                      widest if len(known) == len(dimensions) else None, widest > MAX_PIXEL_M)


def afternoon(instant, longitude):
    """Use local mean solar time to identify the comparable afternoon look."""
    local = instant.astimezone(UTC) + timedelta(hours=longitude / 15)
    return 12 <= local.hour < 18


def bearing_arc(bearings):
    """Find the shortest clockwise arc containing the given true bearings."""
    angles = sorted(angle % 360 for angle in bearings)
    gaps = [b - a for a, b in zip(angles, angles[1:] + [angles[0] + 360])]
    largest = max(range(len(gaps)), key=gaps.__getitem__)
    return angles[(largest + 1) % len(angles)], 360 - gaps[largest]


def edge_estimate(prior, new, pixel_m):
    # Measure from the nearest earlier boundary to outward vertices. Use the
    # outer quarter of those distances to test the whole advancing edge.
    vertices = points(get_coordinates(new.boundary))
    rays = shortest_line(prior, vertices)
    distances = length(rays)
    farthest = max(distances)
    if farthest <= pixel_m:
        return "displacement_below_pixel", None

    starts, ends = get_coordinates(rays[distances >= .75 * farthest]).reshape(-1, 2, 2).transpose(1, 0, 2)
    bearings, _, metres = GEOD.inv(*inverse(*starts.T), *inverse(*ends.T))
    first, span = bearing_arc(bearings)
    if span > MAX_DIRECTION_SPAN:
        return "conflicting_directions", None
    bearing = (first + span / 2) % 360
    distance = float(max(metres))
    uncertainty = math.degrees(math.atan2(pixel_m, float(min(metres))))
    return None, (bearing, first - uncertainty, first + span + uncertainty, distance)


def daily_progression_passes(passes):
    # Each comparison is assigned to its later pass's UTC date, with the
    # earliest afternoon look chosen deterministically on each date.
    daily = {}
    for outline in passes:
        if outline.daytime and afternoon(outline.observed_at, outline.shape.representative_point().x):
            daily.setdefault(outline.observed_at.astimezone(UTC).date(), outline)
    return list(daily.values())


def adjacent_progression_days(earlier, later):
    start, end = earlier.observed_at, later.observed_at
    return ((end.astimezone(UTC).date() - start.astimezone(UTC).date()).days == 1
            and end - start <= MAX_DAILY_GAP)


def progression(tier, passes, has_gap):
    def suppressed(reason):
        return {"reason": reason, "steps": []}

    if tier != "large":
        return suppressed("not_large")
    daily = daily_progression_passes(passes)
    if len(daily) < 3:
        return suppressed("too_few_passes")

    selected = {p.pass_key for p in daily}
    last_key = daily[-1].pass_key
    prior = MultiPolygon()
    previous = None
    steps, bearings = [], []
    for outline in passes:
        shape = projected(outline.shape.wkb)
        if shape is None:
            return suppressed("unusable_footprint")
        shape = set_precision(shape, .01)
        if outline.pass_key in selected:
            if previous is not None:
                elapsed = outline.observed_at - previous.observed_at
                if not adjacent_progression_days(previous, outline) or has_gap(previous, outline):
                    return suppressed("expected_pass_gap")
                if previous.scan_edge or outline.scan_edge:
                    return suppressed("scan_edge_pixels")
                if previous.pixel_m is None or outline.pixel_m is None:
                    return suppressed("scan_geometry_unknown")
                new = shape.difference(prior)
                if new.area < MIN_NEW_AREA_M2:
                    return suppressed("too_small_new_area")
                pixel_m = max(previous.pixel_m, outline.pixel_m)
                reason, estimate = edge_estimate(prior, new, pixel_m)
                if reason:
                    return suppressed(reason)
                bearing, low, high, metres = estimate
                bearings.append(bearing)
                km_per_day = timedelta(days=1) / elapsed / 1000
                steps.append({
                    "from_pass_key": previous.pass_key,
                    "to_pass_key": outline.pass_key,
                    "from_at": previous.observed_at.isoformat(),
                    "to_at": outline.observed_at.isoformat(),
                    "new_area_m2": round(new.area),
                    "sector": COMPASS[int((bearing + 22.5) / 45) % len(COMPASS)],
                    "bearing_start_deg": math.floor(low) % 360,
                    "bearing_end_deg": math.ceil(high) % 360,
                    "apparent_rate_min_km_per_day": round(max(0, metres - pixel_m) * km_per_day, 2),
                    "apparent_rate_max_km_per_day": round((metres + pixel_m) * km_per_day, 2),
                })
            previous = outline
            if outline.pass_key == last_key:
                break
        prior = prior.union(shape)
    if bearing_arc(bearings)[1] > MAX_DIRECTION_SPAN:
        return suppressed("conflicting_directions")
    return {"reason": None, "steps": steps}


def valid_frp(row):
    value = row["frp_mw"]
    # VIIRS can report zero for saturation or a failed retrieval.
    if value is None or not math.isfinite(value) or value < 0 or (row["instrument"] == "VIIRS" and value == 0):
        return None
    return value


def frp_sample(values):
    numeric = [value for value in values if value is not None]
    return {"max_mw": max(numeric, default=None), "median_mw": median(numeric) if numeric else None,
            "valid_count": len(numeric), "missing_count": len(values) - len(numeric)}


def frp_metrics(observations):
    # The tracker selects one canonical physical observation, and source_key
    # identifies its provider-native row across retries. VIIRS M13 FRP is
    # already apportioned across I-band pixels in the audited products.
    series = defaultdict(dict)
    for row in sorted(observations, key=lambda r: (r["observed_at"], r["pass_key"])):
        key = (row["instrument"], row["satellite"], row["source"], row["product"])
        values = series[key]
        retrieval = row["source_key"]
        power = valid_frp(row)
        if retrieval not in values or (values[retrieval][2] is None and power is not None):
            values[retrieval] = (row["pass_key"], row["observed_at"], power)

    result = []
    for (instrument, satellite, source, product), values in sorted(series.items()):
        by_pass = defaultdict(list)
        for key, when, power in values.values():
            by_pass[key].append((when, power))
        can_sum = (
            (instrument == "VIIRS" and source == "firms" and product.startswith("VIIRS_"))
            or (instrument == "VIIRS" and source == "noaa_nodd" and product.endswith("_EFIRE"))
            or (instrument, source) in {("MODIS", "firms"), ("SLSTR", "cdse")}
        )
        passes = []
        for key, rows in by_pass.items():
            when = min(when for when, _ in rows)
            sample = [power for _, power in rows]
            numeric = [power for power in sample if power is not None]
            passes.append({"pass_key": key, "observed_at": when.isoformat(), **frp_sample(sample),
                           "sum_mw": math.fsum(numeric) if can_sum and numeric else None})
        result.append({
            "instrument": instrument, "satellite": satellite, "source": source, "product": product,
            "sum_method": "observed_pixel_sum" if can_sum else None,
            **frp_sample([power for _, _, power in values.values()]),
            "passes": sorted(passes, key=lambda p: (p["observed_at"], p["pass_key"])),
        })
    return result


def coverage_metrics(passes, as_of):
    wording = {item.key.split(".")[1]: asdict(item) for item in coverage_wording(passes, as_of)}
    result = {"cloud": "unknown", "delivered_no_detection": wording.get("notSeen", {}).get("count", 0),
              "missed_or_not_delivered": wording.get("noData", {}).get("count", 0),
              "not_seen": wording.get("notSeen"), "no_data": wording.get("noData")}
    # The two fields a reader needs for each pass that delivered data without
    # this event: the middle of the pass over the fire, and the satellite.
    def looks(status):
        return [
            [(p.starts_at + (p.ends_at - p.starts_at) / 2).astimezone(UTC).strftime("%Y-%m-%dT%H:%MZ"), p.satellite]
            for p in passes if p.confidence == "fresh" and p.due_at <= as_of and p.status == status
        ]
    result["not_seen_passes"] = looks("observed_with_no_fire_detected")
    if beside := looks("hotspots_beside"):
        result["beside_passes"] = beside
    counts = sky_counts(passes, as_of)
    if counts.get("clear") or counts.get("cloudy"):
        result["sky_counts"] = {state: counts.get(state, 0) for state in ("clear", "cloudy", "unknown")}
    return result


def meteosat_series(pixels):
    slots = defaultdict(dict)
    for row in pixels:
        # The connector stores the nominal scan time and one source key per
        # native pixel per scan. Do not assign a polar pass identity to it.
        slots[row["observed_at"].astimezone(UTC)][row["source_key"]] = valid_frp(row)
    readings = []
    for slot, values in sorted(slots.items()):
        numeric = [value for _, value in sorted(values.items()) if value is not None]
        readings.append({
            "observed_at": slot.isoformat(), "pixel_count": len(values),
            "sum_mw": round(math.fsum(numeric), 3) if numeric else None,
            "missing_frp_count": len(values) - len(numeric),
        })
    if not readings:
        return None
    return {
        "slot_minutes": 15, "pixel_count": sum(row["pixel_count"] for row in readings),
        "first_detected_at": readings[0]["observed_at"], "last_detected_at": readings[-1]["observed_at"],
        "rows": readings,
    }


def ordered_outlines(clusters, viirs):
    return sorted(outlines(clusters, viirs), key=lambda row: (row.observed_at, row.pass_key))


def derive_products(tier, clusters, viirs, coarse, coverage, has_gap, *, meteosat=(), passes=None,
                    previous=None):
    if passes is None:
        passes = ordered_outlines(clusters, viirs)
    rows = [(p.pass_key, p.observed_at, p.satellite, p.viirs_count, list(p.footprint_methods), geometry_hex(p.shape))
            for p in passes]
    movement = progression(tier, passes, has_gap)
    frp = frp_metrics([*viirs, *coarse])
    pilot = meteosat_series(meteosat) if tier == "large" else None
    products = product_digest(rows, movement, frp, coverage, pilot, meteosat), movement, frp, coverage, rows, pilot
    if previous is None:
        return products, False
    # The saved digest covers every product. If swapping in the saved coverage
    # reproduces it, then the passes since the last sighting are all that changed.
    return products, product_digest(rows, movement, frp, previous["coverage"], pilot, meteosat) == previous["digest"]


def product_digest(rows, movement, frp, coverage, pilot, meteosat):
    inputs = [rows, movement, frp, coverage]
    if pilot:
        inputs.extend((pilot, sorted({(row["observed_at"], row["source_key"]) for row in meteosat})))
    return digest(inputs)


def save_products(db, batch):
    with db.cursor().copy("""
        COPY fire_event_products (event_id, revision, input_digest, progression, frp_by_sensor, coverage, meteosat)
        FROM STDIN
    """) as stream:
        for event_id, revision, (token, movement, frp, coverage, _, meteosat) in batch:
            stream.write_row((event_id, revision, token, Jsonb(movement), Jsonb(frp), Jsonb(coverage),
                              Jsonb(meteosat) if meteosat else None))
    with db.cursor().copy("""
        COPY fire_event_pass_metrics (event_id, revision, pass_key, observed_at, satellite, viirs_count,
                                      footprint_methods, footprint) FROM STDIN
    """) as stream:
        for event_id, revision, (_, _, _, _, rows, _) in batch:
            for row in rows:
                stream.write_row((event_id, revision, *row))


def update_coverage(db, batch):
    """Refresh the current coverage revision and its products in place.

    The new ledger sequence tells the publisher and the change feed to read
    the revision again. Lineage only points at superseded revisions and at
    merge or split revisions, so it never holds the sequence replaced here.
    """
    ids, revisions, statuses, fields, watermarks, tokens, coverages = zip(*batch)
    db.execute("""
        UPDATE fire_event_revisions r
        SET sequence = DEFAULT, recorded_at = transaction_timestamp(), changed_fields = u.fields::text[],
            summary = jsonb_set(r.summary, '{status}', u.status), input_watermark = u.watermark
        FROM unnest(%s::text[], %s::int[], %s::jsonb[], %s::text[], %s::jsonb[])
            AS u(event_id, revision, status, fields, watermark)
        WHERE (r.event_id, r.revision) = (u.event_id, u.revision) AND r.reason = 'coverage'
    """, (list(ids), list(revisions), list(statuses), ["{" + ",".join(names) + "}" for names in fields],
          list(watermarks)))
    db.execute("""
        UPDATE fire_event_products p SET input_digest = u.token, coverage = u.coverage
        FROM unnest(%s::text[], %s::int[], %s::text[], %s::jsonb[]) AS u(event_id, revision, token, coverage)
        WHERE (p.event_id, p.revision) = (u.event_id, u.revision)
    """, (list(ids), list(revisions), list(tokens), list(coverages)))
