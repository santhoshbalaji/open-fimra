"""Evidence and identity rules for the public Fire Map ledger."""

import base64
import hashlib
import json
import math
from collections import defaultdict
from dataclasses import asdict, replace
from datetime import timedelta

from shapely import MultiPolygon, normalize, unary_union

from fire_clusters import geometry_hex, statistics
from fire_link_geometry import SAME_PASS
from fire_pass_evidence import BESIDE_TEXT, coverage_wording, sky_counts, sky_wording

STATUS_HORIZON = timedelta(days=7)
STATUS_INTERVAL = timedelta(hours=3)


def digest(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()
    return hashlib.sha256(encoded).hexdigest()


def allocation(version, group_key, first_seen, attempt=0):
    key = digest(["fire-event-v1", version, group_key, attempt])
    token = base64.b32encode(bytes.fromhex(key[:32])).decode().rstrip("=")
    return f"IN-{first_seen.year:04d}-{token}", key


def identity_claims(prior, groups, overlaps):
    """Return the surviving ID per group and each predecessor's ordered parts.

    An old ID can claim only one part. Weight the overlap by distinct VIIRS
    observations from the predecessor, with a stable tie-break for equal parts.
    """
    claims = defaultdict(list)
    parts = {}
    for event_id, matches in overlaps.items():
        if not matches:
            continue
        parts[event_id] = sorted(matches, key=lambda key: (-matches[key], -groups[key]["viirs_count"], key))
        claims[parts[event_id][0]].append(event_id)
    chosen = {
        key: min(ids, key=lambda event_id: (prior[event_id]["summary"]["first_seen"],
                                           -prior[event_id]["summary"]["viirs_count"], event_id))
        for key, ids in claims.items()
    }
    return chosen, parts


def passes_with_fire(passes, clusters):
    """IDs of the expected passes in which this fire was seen.

    Match on satellite and time. A sighting can have a key without an orbit,
    or one from before its orbit was renumbered, and source times can be cut
    to the minute, which puts them just before the predicted scan.
    """
    return {p.pass_id for p in passes
            if any(row["satellite"] == p.satellite and abs(p.starts_at - row["link_at"]) < SAME_PASS
                   for row in clusters)}


def subsequent_passes(passes, known_passes, last_seen, as_of):
    cutoff = min(as_of, last_seen + STATUS_HORIZON)
    subsequent = [p for p in passes if p.instrument == "VIIRS" and p.pass_id not in known_passes
                  and p.confidence == "fresh" and last_seen < p.starts_at <= p.ends_at <= cutoff
                  and p.due_at <= cutoff]
    # A receipt proves data arrived. Only VIIRS membership is evidence that
    # this particular event was seen, even if a receipt includes other heat.
    return [replace(p, status="observed_with_no_fire_detected")
            if p.status == "observed_with_fire" else p for p in subsequent]


def event_status(passes, known_passes, last_seen, as_of):
    opportunities = subsequent_passes(passes, known_passes, last_seen, as_of)
    if not opportunities:
        return {"key": "fireEvent.seenLastPass", "count": 0, "text": "Seen in the last pass"}
    latest = max(opportunities, key=lambda p: (p.ends_at, p.pass_id))
    if latest.status == "hotspots_beside":
        return {"key": "fireEvent.hotspotsBeside", "count": 0, "text": BESIDE_TEXT}
    if latest.status == "observed_with_no_fire_detected":
        counts = sky_counts(opportunities, as_of)
        if counts.get("clear") or counts.get("cloudy"):
            return asdict(sky_wording(counts[latest.cloud], latest.cloud))
    wordings = coverage_wording(opportunities, as_of)
    prefix = "firePass.noData." if latest.status == "data_not_received" else "firePass.notSeen."
    wording = next(item for item in wordings if item.key.startswith(prefix))
    return {"key": wording.key, "count": wording.count, "text": wording.text}


def sensor_metrics(observations):
    passes = defaultdict(set)
    series = defaultdict(lambda: defaultdict(list))
    for row in observations:
        instrument, pass_key = row["instrument"], row["pass_key"]
        passes[instrument].add(pass_key)
        values = series[(instrument, row["satellite"], row["source"], row["product"])][pass_key]
        frp = row["frp_mw"]
        if frp is not None and math.isfinite(frp):
            values.append(frp)
    frp_by_sensor = defaultdict(list)
    for (instrument, satellite, source, product), by_pass in sorted(series.items()):
        values = [value for key in sorted(by_pass) for value in sorted(by_pass[key])]
        frp_by_sensor[instrument].append({
            "satellite": satellite, "source": source, "product": product, **statistics(values),
            "peak_pass_mw": max((math.fsum(pixels) for pixels in by_pass.values() if pixels), default=None),
        })
    return {sensor: len(keys) for sensor, keys in passes.items()}, dict(frp_by_sensor)


def event_attributes(group, clusters, viirs, coarse, status):
    pass_counts, frp = sensor_metrics([*viirs, *coarse])
    first, last = min(row["observed_at"] for row in viirs), max(row["observed_at"] for row in viirs)
    primary = next((row for row in clusters if row["state_lgd_code"] is not None), clusters[0])
    extent = unary_union([row["shape"] for row in clusters])
    footprint = geometry_hex(normalize(MultiPolygon([extent]) if extent.geom_type == "Polygon" else extent))
    stationary = group["tier"] == "persistent_stationary_heat"
    summary = {
        "first_seen": first.isoformat(), "last_seen": last.isoformat(), "viirs_count": group["viirs_count"],
        "tree_cover_count": group["tree_cover_count"], "pass_count_by_sensor": pass_counts,
        "frp_by_sensor": frp, "tier": group["tier"], "stationary_heat": stationary,
        "public_eligible": group["public_eligible"],
        "rank_eligible": group["public_eligible"] and group["tier"] in {"tracked", "large"},
        **{key: primary[key] for key in ("state_lgd_code", "state_name", "district_lgd_code", "district_name")},
        "status": status, "lineage_state": "current",
    }
    return summary, footprint


def revision_fields(prior, summary, footprint_key, lineage_changed):
    previous = prior["summary"] if prior else {}
    fields = {key for key in previous.keys() | summary.keys()
              if key not in previous or key not in summary or previous[key] != summary[key]}
    if footprint_key != (prior["footprint_key"] if prior else None):
        fields.add("footprint")
    if lineage_changed:
        fields.add("lineage")
    return sorted(fields)
