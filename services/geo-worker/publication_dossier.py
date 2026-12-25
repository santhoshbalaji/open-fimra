"""Bounded public projections of revision products and footprint samples."""

import re
from collections import defaultdict
from datetime import datetime
from operator import itemgetter

from context_raster import SETTLEMENT_BANDS
from fire_event_products import COMPASS, bearing_arc
from fire_pass_evidence import no_data_wording, not_seen_wording, sky_wording
from publication_rows import POINT_SOURCES, utc_text

SUMMARY_BYTES = 60_000
PASS_BYTES = 23_000
MAX_PASSES = 24
MAX_FRP_ROWS = 48
MAX_METEOSAT_ROWS = 48
MAX_STEPS = 12
MAX_HISTORY = 6
MAX_NOT_SEEN = 64
INSTRUMENTS = ("VIIRS", "MODIS", "SLSTR")
REASONS = ("initial", "late_data", "merge", "split", "correction", "coverage")
SUPPRESSIONS = (
    "not_large", "too_few_passes", "unusable_footprint", "expected_pass_gap",
    "scan_edge_pixels", "scan_geometry_unknown", "too_small_new_area",
    "displacement_below_pixel", "conflicting_directions",
)
CLASSES = ("10", "20", "30", "40", "50", "60", "70", "80", "90", "95", "100", "unmapped")
LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._+/-]{0,63}")


def label(value):
    return value if isinstance(value, str) and LABEL.fullmatch(value) else None


def timestamp(value):
    try:
        stamp = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return utc_text(stamp) if stamp.tzinfo else None


def number(value):
    if type(value) is int:
        return value if abs(value) <= 2**53 - 1 else None
    if type(value) is float and -2**53 < value < 2**53:
        return value
    return None


def count(value):
    return value if type(value) is int and 0 <= value <= 2**31 - 1 else None


def progression(raw):
    reason = raw.get("reason")
    if reason in SUPPRESSIONS:
        return {"reason": reason}
    steps = []
    incoming = raw.get("steps", [])
    for item in incoming[-MAX_STEPS:]:
        start, end = (timestamp(item.get(key)) for key in ("from_at", "to_at"))
        sector = item.get("sector")
        bearing_start, bearing_end, minimum, maximum = (number(item.get(key)) for key in (
            "bearing_start_deg", "bearing_end_deg", "apparent_rate_min_km_per_day", "apparent_rate_max_km_per_day"))
        if (not start or not end or start >= end or sector not in COMPASS
                or None in (bearing_start, bearing_end, minimum, maximum)
                or not (0 <= bearing_start < 360 and 0 <= bearing_end < 360 and 0 <= minimum <= maximum)):
            continue
        days = (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds() / 86400
        steps.append({
            "from_at": start, "to_at": end, "sector": sector, "bearing_deg": [bearing_start, bearing_end],
            "distance_km": [round(minimum * days, 2), round(maximum * days, 2)],
            "rate_km_per_day": [minimum, maximum],
        })
    return {"steps": steps, "partial": len(steps) < len(incoming)} if steps else None


def frp_rows(series):
    latest, remaining = [], []
    for group in series:
        instrument, satellite, source, product = (group.get(key) for key in
                                                   ("instrument", "satellite", "source", "product"))
        if instrument not in INSTRUMENTS or source not in POINT_SOURCES or not label(satellite) or not label(product):
            continue
        rows = []
        for item in group.get("passes", [])[-MAX_FRP_ROWS:]:
            when = timestamp(item.get("observed_at"))
            valid, missing = count(item.get("valid_count")), count(item.get("missing_count"))
            if not when or valid is None or missing is None:
                continue
            values = {key: number(item.get(key)) for key in ("max_mw", "median_mw")}
            if group.get("sum_method") == "observed_pixel_sum":
                values["sum_mw"] = number(item.get("sum_mw"))
            rows.append({
                "instrument": instrument, "satellite": satellite, "source": source, "product": product,
                "observed_at": when, "valid_count": valid, "missing_count": missing, **values,
            })
        if rows:
            latest.append(rows[-1])
            remaining.extend(rows[:-1])
    if not latest:
        return None
    # A fast-cadence sensor must not push every reading from other products
    # out of the detail. Keep one latest sample per series before filling.
    observed = itemgetter("observed_at")
    chosen = sorted(latest, key=observed, reverse=True)[:MAX_FRP_ROWS]
    chosen.extend(sorted(remaining, key=observed, reverse=True)[:MAX_FRP_ROWS - len(chosen)])
    return {"rows": sorted(chosen, key=observed), "partial": (
        sum(len(group.get("passes", [])) for group in series) > len(chosen)
    )}


def coverage(raw):
    result = {"cloud": "unknown"}
    for key, field, wording in (
        ("delivered_no_detection", "not_seen", not_seen_wording),
        ("missed_or_not_delivered", "no_data", no_data_wording),
    ):
        if (value := count(raw.get(key))) is not None:
            result[key] = value
            if value:
                result[field] = wording(value).text
    if isinstance(raw.get("sky_counts"), dict):
        counts = {state: count(raw["sky_counts"].get(state)) for state in ("clear", "cloudy", "unknown")}
        if (None not in counts.values() and (counts["clear"] or counts["cloudy"])
                and sum(counts.values()) == result.get("delivered_no_detection")):
            result.pop("cloud")
            result["sky_counts"] = counts
            result["not_seen"] = " · ".join(sky_wording(n, state).text for state, n in counts.items() if n)
    # Records from before the list was kept have only the count.
    for field, wanted in (("not_seen_passes", result.get("delivered_no_detection")), ("beside_passes", True)):
        if isinstance(rows := raw.get(field), list) and wanted:
            passes = [[timestamp(when), label(satellite)] for when, satellite in rows[-MAX_NOT_SEEN:]]
            result[field] = [row for row in passes if None not in row]
    return result


def products_detail(product, tier):
    detail = {}
    if (rows := frp_rows(product["frp_by_sensor"])) is not None:
        detail["frp"] = rows
    if product["coverage"]:
        detail["coverage"] = coverage(product["coverage"])
    if tier == "large" and (movement := progression(product["progression"])) is not None:
        detail["progression"] = movement
    if tier == "large" and (series := product.get("meteosat")):
        detail["meteosat"] = {
            "slot_minutes": 15, "pixel_count": count(series["pixel_count"]),
            "first_detected_at": timestamp(series["first_detected_at"]),
            "last_detected_at": timestamp(series["last_detected_at"]),
            "rows": [{
                "observed_at": timestamp(row["observed_at"]), "pixel_count": count(row["pixel_count"]),
                "sum_mw": number(row["sum_mw"]), "missing_frp_count": count(row["missing_frp_count"]),
            } for row in series["rows"][-MAX_METEOSAT_ROWS:]],
            "partial": len(series["rows"]) > MAX_METEOSAT_ROWS,
        }
    return detail


def read_context(db, event_ids, version, *, settlement_bands=False, heat_ids=()):
    """Summarize a single configured raster version, using current VIIRS members."""
    if not event_ids or not version:
        return {}
    rows = db.execute("""
        SELECT m.event_id, c.elevation_min_m, c.elevation_max_m, c.slope_mean_deg, c.slope_max_deg,
               c.aspect_deg, c.land_cover_shares, ST_Area(e.generated_footprint::geography) AS area,
               c.footprint_version IS NOT NULL AS sampled, CASE WHEN %s THEN c.settlement_band END AS settlement_band
        FROM fire_event_members m
        LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (m.detection_id, m.observed_at)
            AND e.generated_footprint IS NOT NULL
        LEFT JOIN detection_footprint_context c ON (c.detection_id, c.observed_at) = (e.detection_id, e.observed_at)
            AND c.reference_version = %s AND c.footprint_version = e.footprint_version
        WHERE m.event_id = ANY(%s) AND (c.footprint_version IS NOT NULL OR %s)
        ORDER BY m.event_id, m.detection_id, m.observed_at
    """, (settlement_bands, version, event_ids, settlement_bands))
    groups = defaultdict(list)
    for row in rows:
        groups[row["event_id"]].append(row)
    return {event_id: context for event_id, members in groups.items()
            if (context := event_context(members, version, settlement_bands and event_id not in heat_ids))}


def event_context(members, version, settlement_bands):
    samples = [row for row in members if row["sampled"]]
    if not samples:
        return None
    context = footprint_context(samples, version)
    if settlement_bands:
        ranks = [row["settlement_band"] for row in members]
        if all(rank is not None and 0 <= rank < len(SETTLEMENT_BANDS) for rank in ranks):
            context["settlement_band"] = SETTLEMENT_BANDS[min(ranks)]
    return context


def footprint_context(rows, version):
    terrain = {}
    for key, low, high in (("elevation_m", "elevation_min_m", "elevation_max_m"),
                            ("slope_deg", "slope_mean_deg", "slope_max_deg")):
        ranges = [(row[low], row[high]) for row in rows if row[low] is not None and row[high] is not None]
        if ranges:
            terrain[key] = [round(min(pair[0] for pair in ranges), 1), round(max(pair[1] for pair in ranges), 1)]
    directions = [row["aspect_deg"] for row in rows if row["aspect_deg"] is not None]
    if directions:
        start, span = bearing_arc(directions)
        terrain["aspect_deg"] = [round(start, 1) % 360, round(span, 1)]

    shares = dict.fromkeys(CLASSES, 0.0)
    total = 0
    for row in rows:
        area = row["area"]
        values = row["land_cover_shares"]
        if not area or not values:
            continue
        total += area
        for key in CLASSES:
            if (share := number(values.get(key))) is not None and 0 <= share <= 1:
                shares[key] += share * area
    context = {"sampling_version": label(version), "sampled_footprints": len(rows)}
    if terrain:
        context["terrain"] = terrain
    if total:
        context["land_cover_shares"] = {key: round(value / total, 6) for key, value in shares.items()}
    return context


def distance_band(distance):
    if distance < 500:
        return "under_500_m"
    if distance < 2000:
        return "500_m_to_2_km"
    if distance < 5000:
        return "2_to_5_km"
    return "5_km_or_more"
