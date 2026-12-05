"""Private delivery and location evidence for inventoried polar passes."""

import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

from psycopg.rows import dict_row
from shapely import unary_union
from shapely.geometry import Point, Polygon

from fire_pass_validation import MATCH_MARGIN, observed_window
from orbit_elements import BY_NAME, element_confidence, parse_element
from orbit_prediction import INDIA, Orbit, ascending_node, local_scan, regional_swath_slices
from publication_rows import satellite_name

GRACE = {
    "firms_nrt": timedelta(hours=4),
    "firms_sp": timedelta(days=180),
    "noaa_nodd": timedelta(hours=2),
    "cdse": timedelta(hours=4),
}
NODD_TIMES = re.compile(r"_s(\d{15})_e(\d{15})_c\d{15}\.nc$")
CloudState = Literal["unknown", "clear", "cloudy"]
DeliveryState = Literal["received_with_fire", "received_no_fire", "pending", "missed"]
LocationState = Literal["observed_with_fire", "observed_with_no_fire_detected", "data_not_received", "not_yet_due"]


@dataclass(frozen=True)
class Product:
    feed: str
    source: str
    name: str


PRODUCTS = {
    sat: (Product("firms_nrt", "firms", stem + "_NRT"), Product("firms_sp", "firms", stem + "_SP"))
    for sat, stem in (("NOAA-20", "VIIRS_NOAA20"), ("NOAA-21", "VIIRS_NOAA21"), ("Suomi NPP", "VIIRS_SNPP"),
                      ("Aqua", "MODIS"), ("Terra", "MODIS"))
}
for satellite, code in (("NOAA-20", "NOAA20"), ("NOAA-21", "NOAA21")):
    PRODUCTS[satellite] += (Product("noaa_nodd", "noaa_nodd", f"VIIRS_{code}_EFIRE"),)
for satellite, code in (("Sentinel-3A", "S3A"), ("Sentinel-3B", "S3B")):
    PRODUCTS[satellite] = (Product("cdse", "cdse", f"SLSTR_{code}_FRP"),)


@dataclass(frozen=True)
class Receipt:
    kind: Literal["granule", "detection", "ingest_run"]
    key: str
    received_at: datetime
    has_fire: bool


@dataclass(frozen=True)
class Delivery:
    product: Product
    due_at: datetime
    state: DeliveryState
    evidence: Receipt | None
    first_received_at: datetime | None


@dataclass(frozen=True)
class PassEvidence:
    pass_id: str
    satellite: str
    instrument: str
    starts_at: datetime
    ends_at: datetime
    confidence: str
    status: LocationState
    due_at: datetime
    deliveries: tuple[Delivery, ...]
    cloud: CloudState = "unknown"


@dataclass(frozen=True)
class CoverageWording:
    key: str
    count: int
    text: str


def not_seen_wording(count: int) -> CoverageWording:
    if count == 1:
        return CoverageWording("firePass.notSeen.one", count, "Not seen in 1 expected pass · cloud unknown")
    return CoverageWording("firePass.notSeen.other", count, f"Not seen in {count} expected passes · cloud unknown")


def no_data_wording(count: int) -> CoverageWording:
    if count == 1:
        return CoverageWording("firePass.noData.one", count, "No data received for 1 pass")
    return CoverageWording("firePass.noData.other", count, f"No data received for {count} passes")


def coverage_wording(passes: list[PassEvidence], as_of: datetime) -> list[CoverageWording]:
    """Count each fresh physical pass once, after its live delivery grace."""
    counts = Counter(p.status for p in passes if p.confidence == "fresh" and p.due_at <= as_of)
    return [render(counts[status]) for status, render in (
        ("observed_with_no_fire_detected", not_seen_wording), ("data_not_received", no_data_wording),
    ) if counts[status]]


INVENTORY = """
    SELECT p.id, p.pass_start, p.pass_end, p.satellite, p.instrument, p.confidence,
           p.orbit_number, p.ascending_node, {fields}
    FROM fire_passes p {join}
    WHERE p.in_region AND p.satellite = ANY(%s)
      AND tstzrange(p.pass_start, p.pass_end, '[)') && {window}
      {spatial}
    ORDER BY {order}p.pass_start, p.id
"""

ORBIT_ELEMENTS_JOIN = """
    JOIN fire_orbit_elements e ON (e.norad_id, e.epoch, e.digest) = (p.norad_id, p.element_epoch, p.element_digest)
"""

GRANULES = """
    SELECT product, object_key, received_at, has_fire FROM fire_granule_receipts
    WHERE source = ANY(%s) AND product = ANY(%s) AND received_at <= %s
      AND tstzrange(sensing_start, sensing_end, '[)') && tstzrange(%s, %s, '[)')
      AND ST_Intersects(footprint, ST_GeomFromWKB(%s, 4326))
"""

DETECTIONS = """
    SELECT d.source, d.product, d.satellite, d.observed_at, d.source_key, d.ingested_at,
           d.raw->>'object_key' AS object_key, d.raw->>'granule_start' AS granule_start,
           d.raw->>'granule_end' AS granule_end
    FROM detections d {join}
    WHERE d.workspace_id IS NULL AND d.source = ANY(%s) AND d.product = ANY(%s)
      AND d.ingested_at <= %s AND d.observed_at >= %s AND d.observed_at < %s
      AND ST_Intersects({footprint}, ST_GeomFromWKB(%s, 4326))
"""

FIRMS_RUN = """
    SELECT id, coalesce(fetched_at, finished_at) AS received_at FROM ingest_runs
    WHERE source = 'firms' AND workspace_id IS NULL AND status = 'succeeded'
      AND (installation_poll OR kind = 'backfill') AND product = %s
      AND tstzrange(window_start, window_end, '[]') @> tstzrange(%s, %s, '[)')
      AND coverage_key = sha256(ST_AsEWKB(ST_Normalize(ST_GeomFromWKB(%s, 4326))))
      AND coalesce(fetched_at, finished_at) BETWEEN %s AND %s
    ORDER BY received_at, id LIMIT 1
"""

UPSERT = """
    INSERT INTO fire_pass_deliveries AS saved
        (pass_id, source, product, due_at, state, evidence_kind, evidence_key, received_at)
    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
    ON CONFLICT (pass_id, source, product) DO UPDATE SET
        due_at = excluded.due_at, state = excluded.state, evidence_kind = excluded.evidence_kind,
        evidence_key = excluded.evidence_key, received_at = excluded.received_at
    WHERE (saved.due_at, saved.state, saved.evidence_kind, saved.evidence_key, saved.received_at)
          IS DISTINCT FROM
          (excluded.due_at, excluded.state, excluded.evidence_kind, excluded.evidence_key, excluded.received_at)
"""


def inventory_rows(db, start, end, satellites, area=None):
    if area is None:
        fields, join, spatial = "ST_AsBinary(p.bounds) AS area", "", ""
        args = (list(satellites), start, end)
    else:
        fields, join = "e.omm", ORBIT_ELEMENTS_JOIN
        spatial = "AND ST_Intersects(p.bounds, ST_GeomFromWKB(%s, 4326))"
        args = (list(satellites), start, end, area.wkb)
    with db.cursor(row_factory=dict_row) as cursor:
        return cursor.execute(INVENTORY.format(
            fields=fields, join=join, spatial=spatial, window="tstzrange(%s, %s, '[)')", order="",
        ), args).fetchall()


def point_inventory(db, windows, satellites):
    """Load the same orbit candidates for multiple point windows in one query."""
    inventory = {key: [] for key in windows}
    if windows:
        starts, ends, points = zip(*windows.values())
        sql = INVENTORY.format(
            fields="w.key, e.omm",
            join=ORBIT_ELEMENTS_JOIN + """
                CROSS JOIN unnest(%s::text[], %s::timestamptz[], %s::timestamptz[], %s::bytea[])
                    AS w(key, start_at, end_at, point)
            """,
            spatial="AND ST_Intersects(p.bounds, ST_GeomFromWKB(w.point, 4326))",
            window="tstzrange(w.start_at, w.end_at, '[)')",
            order="w.key, ",
        )
        with db.cursor(row_factory=dict_row) as cursor:
            for row in cursor.execute(sql, (list(windows), list(starts), list(ends),
                                            [point.wkb for point in points], list(satellites))):
                inventory[row.pop("key")].append(row)
    return inventory


def detection_window(row):
    if row["source"] == "cdse":
        when = row["observed_at"]
        return when, when + timedelta(seconds=1)
    window = observed_window(row)
    if window or row["source"] != "noaa_nodd":
        return window
    match = NODD_TIMES.search(row["object_key"] or "")
    if match is None:
        return None
    try:
        start, end = (datetime.strptime(stamp, "%Y%m%d%H%M%S%f").replace(tzinfo=UTC) for stamp in match.groups())
    except ValueError:
        return None
    return (start, end) if timedelta(0) < end - start <= timedelta(minutes=3) else None


def pass_receipts(db, satellite, start, end, area, as_of, *, local):
    products = PRODUCTS[satellite]
    names = [p.name for p in products]
    sources = sorted({p.source for p in products})
    left, right = start - MATCH_MARGIN, end + MATCH_MARGIN
    receipts = defaultdict(list)
    if as_of < left:
        return tuple(delivery(product, end, as_of, ()) for product in products)
    with db.cursor(row_factory=dict_row) as cursor:
        for row in cursor.execute(GRANULES, (sources, names, as_of, left, right, area)):
            # Granules can include fire pixels outside a location being queried.
            receipts[row["product"]].append(Receipt("granule", row["object_key"], row["received_at"],
                                                    row["has_fire"] and not local))
        if local:
            join = "LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (d.id, d.observed_at)"
            footprint = "coalesce(e.generated_footprint, d.geom)"
        else:
            join, footprint = "", "d.geom"
        sql = DETECTIONS.format(join=join, footprint=footprint)
        for row in cursor.execute(sql, (sources, names, as_of, left - timedelta(minutes=3), right, area)):
            if satellite_name((row["satellite"] or "").strip()) != satellite:
                continue
            window = detection_window(row)
            if window and window[0] < right and left < window[1]:
                receipts[row["product"]].append(Receipt("detection", row["object_key"] or row["source_key"],
                                                        row["ingested_at"], True))
        for product in products:
            if product.source != "firms" or receipts[product.name]:
                continue
            # Existing runs keep a hash of the normalized coverage shape. Only
            # the known public ingest envelope can prove this response applies.
            eligible = end if product.feed == "firms_sp" else end + GRACE[product.feed]
            if eligible > as_of:
                continue
            row = cursor.execute(FIRMS_RUN, (product.name, start, end, INDIA.wkb, eligible, as_of)).fetchone()
            if row:
                receipts[product.name].append(Receipt("ingest_run", str(row["id"]), row["received_at"], False))
    return tuple(delivery(product, end, as_of, receipts[product.name]) for product in products)


def delivery(product, end, as_of, receipts):
    due = end + GRACE[product.feed]
    if not receipts:
        return Delivery(product, due, "pending" if as_of < due else "missed", None, None)
    best = min(receipts, key=lambda r: (not r.has_fire, r.kind != "granule", r.received_at, r.key))
    return Delivery(product, due, "received_with_fire" if best.has_fire else "received_no_fire",
                    best, min(r.received_at for r in receipts))


def local_window(row, area):
    element = parse_element(row["omm"])
    node = row["ascending_node"]
    period = timedelta(minutes=2 * math.pi / element.record.no_kozai)
    orbit = Orbit(element, row["orbit_number"], node, ascending_node(element, node + period, period))
    left, right = row["pass_start"], row["pass_end"]
    if isinstance(area, Point):
        scan = local_scan(orbit, area.x, area.y, left - MATCH_MARGIN, right + MATCH_MARGIN)
        if scan:
            return scan.start, scan.end, scan.confidence, area
        return None
    intersections = [(start, end, area.intersection(strip))
                     for start, end, strip in regional_swath_slices(orbit, left, right) if area.intersects(strip)]
    if intersections:
        first, last = intersections[0][0], intersections[-1][1]
        age = max(abs(first - element.epoch), abs(last - element.epoch))
        return first, last, element_confidence(age), unary_union([clip for _, _, clip in intersections])
    return None


def expected_passes(db, area: Point | Polygon, start: datetime, end: datetime, as_of: datetime, *,
                    satellites=BY_NAME, inventory=None) -> list[PassEvidence]:
    """Return private evidence for a WGS 84 point or small polygon in the India envelope.

    The interval is half-open and bounded to 31 days. Polygon scan windows are
    rounded outward to the orbit model's 20-second sampling grid.
    Preloaded inventory must match the area, interval and satellites.
    """
    if not all(t.utcoffset() is not None for t in (start, end, as_of)) or not timedelta(0) < end - start <= timedelta(days=31):
        raise ValueError("Use an aware time range of up to 31 days")
    if not isinstance(area, (Point, Polygon)) or area.is_empty or not area.is_valid or not INDIA.covers(area):
        raise ValueError("Use a valid WGS 84 point or polygon inside the India ingest envelope")
    passes = []
    if inventory is None:
        inventory = inventory_rows(db, start, end, satellites, area)
    for row in inventory:
        window = local_window(row, area)
        if window is None:
            continue
        begins, ends, confidence, covered_area = window
        if not (begins < end and start < ends):
            continue
        deliveries = pass_receipts(db, row["satellite"], begins, ends, covered_area.wkb, as_of, local=True)
        due = max(d.due_at for d in deliveries if d.product.feed != "firms_sp")
        if any(d.state == "received_with_fire" for d in deliveries):
            status = "observed_with_fire"
        elif any(d.state == "received_no_fire" for d in deliveries):
            status = "observed_with_no_fire_detected"
        else:
            status = "not_yet_due" if as_of < due else "data_not_received"
        passes.append(PassEvidence(row["id"], row["satellite"], row["instrument"], begins, ends,
                                   confidence, status, due, deliveries))
    return sorted(passes, key=lambda p: (p.starts_at, p.pass_id))


def regional_deliveries(db, start, end, as_of, satellites=BY_NAME):
    for row in inventory_rows(db, start, end, satellites):
        yield row, pass_receipts(db, row["satellite"], row["pass_start"], row["pass_end"], row["area"], as_of, local=False)


def refresh_deliveries(db, start, end, as_of, satellites=BY_NAME):
    values = []
    for row, deliveries in regional_deliveries(db, start, end, as_of, satellites):
        for d in deliveries:
            values.append((row["id"], d.product.source, d.product.name, d.due_at, d.state,
                           d.evidence.kind if d.evidence else None, d.evidence.key if d.evidence else None,
                           d.first_received_at))
    with db.transaction(), db.cursor() as cursor:
        cursor.executemany(UPSERT, values)
        return {"delivery_rows": len(values), "deliveries_changed": max(0, cursor.rowcount)}


def delivery_report(db, start, end, as_of):
    feeds, lags = defaultdict(Counter), defaultdict(list)
    products = defaultdict(Counter)
    for row, deliveries in regional_deliveries(db, start, end, as_of):
        if row["confidence"] != "fresh":
            continue
        for d in deliveries:
            feed = d.product.feed
            for group in (feeds[feed], products[(feed, d.product.name)]):
                group[d.state] += 1
                if d.first_received_at is not None and d.evidence.kind != "ingest_run":
                    group["received_after_grace" if d.first_received_at > d.due_at else "received_within_grace"] += 1
            if d.first_received_at is not None and d.evidence.kind != "ingest_run":
                lags[feed].append(max(0, (d.first_received_at - row["pass_end"]).total_seconds()))

    def rates(counts):
        received = counts["received_with_fire"] + counts["received_no_fire"]
        expected = received + counts["missed"] + counts["pending"]
        return {"expected": expected, "received": received, "missed": counts["missed"], "pending": counts["pending"],
                "received_share": received / expected if expected else None,
                "within_grace": counts["received_within_grace"], "after_grace": counts["received_after_grace"],
                "without_granule_or_detection_timing": received - counts["received_within_grace"] - counts["received_after_grace"]}

    result = []
    for feed, grace in GRACE.items():
        seconds = sorted(lags[feed])
        percentiles = {f"p{p}": round(seconds[math.ceil(len(seconds) * p / 100) - 1], 2) if seconds else None
                       for p in (50, 90, 95, 99)}
        result.append({"feed": feed, "grace_seconds": int(grace.total_seconds()), **rates(feeds[feed]),
                       "arrival_delay_seconds": percentiles,
                       "products": [{"product": name, **rates(counts)}
                                    for (group, name), counts in sorted(products.items()) if group == feed]})
    return result
