"""Private delivery and location evidence for inventoried polar passes."""

import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import lru_cache, partial
from typing import Literal

from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from shapely import unary_union
from shapely.geometry import Point, Polygon

from fire_pass_validation import MATCH_MARGIN, observed_window
from orbit_elements import BY_NAME, element_confidence, parse_element
from orbit_prediction import INDIA, Orbit, ascending_node, ground_point, local_scan, regional_swath_slices
from publication_rows import satellite_name

GRACE = {
    "firms_nrt": timedelta(hours=4),
    "firms_sp": timedelta(days=180),
    "noaa_nodd": timedelta(hours=2),
    "cdse": timedelta(hours=4),
}
DETECTION_LOOKBACK = timedelta(minutes=3)
NODD_TIMES = re.compile(r"_s(\d{15})_e(\d{15})_c\d{15}\.nc$")
CloudState = Literal["unknown", "clear", "cloudy"]
DeliveryState = Literal["received_with_fire", "received_no_fire", "pending", "missed"]
LocationState = Literal["observed_with_fire", "observed_with_no_fire_detected", "data_not_received", "not_yet_due",
                        "hotspots_beside"]

BESIDE_TEXT = "Hotspots beside this fire in the last pass"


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

PRODUCT_FILTERS = {
    sat: (sorted({p.source for p in products}), [p.name for p in products])
    for sat, products in PRODUCTS.items()
}


@dataclass(frozen=True)
class ReceiptWindow:
    satellite: str
    start: datetime
    end: datetime
    area: bytes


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
    granule_keys: tuple[str, ...] = ()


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
    sky_receipt: tuple[str, str, datetime] | None = None


@dataclass(frozen=True)
class CoverageWording:
    key: str
    count: int
    text: str


def not_seen_wording(count: int) -> CoverageWording:
    if count == 1:
        return CoverageWording("firePass.notSeen.one", count, "Not seen in 1 expected pass · cloud unknown")
    return CoverageWording("firePass.notSeen.other", count, f"Not seen in {count} expected passes · cloud unknown")


def sky_wording(count: int, sky: CloudState) -> CoverageWording:
    if sky == "unknown":
        return not_seen_wording(count)
    plural = "one" if count == 1 else "other"
    passes = "pass" if count == 1 else "passes"
    if sky == "clear":
        return CoverageWording(f"firePass.notSeenClear.{plural}", count, f"Not seen in {count} clear-sky {passes}")
    return CoverageWording(f"firePass.notSeenCloudy.{plural}", count, f"Not seen in {count} expected {passes} · cloudy")


def sky_counts(passes, as_of):
    return dict(Counter(p.cloud for p in passes if p.confidence == "fresh" and p.due_at <= as_of
                        and p.status == "observed_with_no_fire_detected"))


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
    WHERE source = ANY({sources}) AND product = ANY({names}) AND received_at <= {as_of}
      AND tstzrange(sensing_start, sensing_end, '[)') && tstzrange({left}, {right}, '[)')
      AND ST_Intersects(footprint, {area})
"""

DETECTIONS = """
    SELECT d.source, d.product, d.satellite, d.observed_at, d.source_key, d.ingested_at,
           d.raw->>'object_key' AS object_key, d.raw->>'granule_start' AS granule_start,
           d.raw->>'granule_end' AS granule_end
    FROM detections d {join}
    WHERE d.workspace_id IS NULL AND d.source = ANY({sources}) AND d.product = ANY({names})
      AND d.ingested_at <= {as_of} AND d.observed_at >= {left} AND d.observed_at < {right}
      {spatial}
"""

LOCAL_BATCH_DETECTIONS = """
    SELECT d.*
    FROM (
        SELECT e.detection_id AS id, e.observed_at
        FROM detection_enrichment e
        WHERE e.generated_footprint IS NOT NULL
          AND e.observed_at >= {left} AND e.observed_at < {right}
          AND ST_Intersects(e.generated_footprint, {area})
        UNION ALL
        SELECT d.id, d.observed_at
        FROM detections d
        WHERE d.workspace_id IS NULL
          AND d.observed_at >= {left} AND d.observed_at < {right}
          AND ST_Intersects(d.geom, {area})
          AND NOT EXISTS (
              SELECT FROM detection_enrichment e
              WHERE (e.detection_id, e.observed_at) = (d.id, d.observed_at)
                AND e.generated_footprint IS NOT NULL
          )
    ) hit
    CROSS JOIN LATERAL (
        {detections}
        OFFSET 0
    ) d
"""

FIRMS_RUN = """
    SELECT id, coalesce(fetched_at, finished_at) AS received_at FROM ingest_runs
    WHERE source = 'firms' AND workspace_id IS NULL AND status = 'succeeded'
      AND (installation_poll OR kind = 'backfill') AND product = {product}
      AND tstzrange(window_start, window_end, '[]') @> tstzrange({start}, {end}, '[)')
      AND coverage_key = {coverage_key}
      AND coalesce(fetched_at, finished_at) BETWEEN {eligible} AND {as_of}
    ORDER BY received_at, id LIMIT 1
"""

SINGLE_PASS = dict(sources="%s", names="%s", as_of="%s", left="%s", right="%s", area="ST_GeomFromWKB(%s, 4326)")
INDIA_COVERAGE_KEY = "sha256(ST_AsEWKB(ST_Normalize(ST_GeomFromWKB(%s, 4326))))"

# OFFSET 0 keeps the lookup parameterized by each window.
BATCH_WINDOWS = """
    WITH filters AS (
        SELECT * FROM jsonb_to_recordset(%s) AS f(satellite text, sources text[], names text[])
    )
    SELECT w.key, r.* FROM unnest(%s::bigint[], %s::text[], %s::timestamptz[], %s::timestamptz[],
                                %s::bytea[]) AS w(key, satellite, left_at, right_at, area)
    JOIN filters f USING (satellite)
    CROSS JOIN LATERAL (
        {query}
        OFFSET 0
    ) r
"""

BATCH_PASS = dict(sources="f.sources", names="f.names", as_of="%s", left="w.left_at",
                  right="w.right_at", area="ST_GeomFromWKB(w.area, 4326)")

BATCH_FIRMS_RUN = """
    WITH settings AS MATERIALIZED (
        SELECT {coverage_key} AS coverage_key, %s::timestamptz AS as_of
    )
    SELECT w.key, w.product, r.* FROM unnest(%s::bigint[], %s::text[], %s::timestamptz[], %s::timestamptz[],
                                            %s::timestamptz[]) AS w(key, product, start_at, end_at, eligible)
    CROSS JOIN settings s
    CROSS JOIN LATERAL ({query}) r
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
        keys = list(windows)
        sql = INVENTORY.format(
            fields="w.ordinality, e.omm",
            join=ORBIT_ELEMENTS_JOIN + """
                CROSS JOIN unnest(%s::timestamptz[], %s::timestamptz[], %s::bytea[]) WITH ORDINALITY
                    AS w(start_at, end_at, point, ordinality)
            """,
            spatial="AND ST_Intersects(p.bounds, ST_GeomFromWKB(w.point, 4326))",
            window="tstzrange(w.start_at, w.end_at, '[)')",
            order="w.ordinality, ",
        )
        with db.cursor(row_factory=dict_row) as cursor:
            for row in cursor.execute(sql, (list(starts), list(ends),
                                            [point.wkb for point in points], list(satellites))):
                inventory[keys[row.pop("ordinality") - 1]].append(row)
    return inventory


def nodd_window(key):
    match = NODD_TIMES.search(key)
    if match is None:
        return None
    try:
        start, end = (datetime.strptime(stamp, "%Y%m%d%H%M%S%f").replace(tzinfo=UTC) for stamp in match.groups())
    except ValueError:
        return None
    return (start, end) if timedelta(0) < end - start <= timedelta(minutes=3) else None


def detection_window(row):
    if row["source"] == "cdse":
        when = row["observed_at"]
        return when, when + timedelta(seconds=1)
    window = observed_window(row)
    if window or row["source"] != "noaa_nodd":
        return window
    return nodd_window(row["object_key"] or "")


def detection_receipt(row, satellite, left, right):
    if satellite_name((row["satellite"] or "").strip()) != satellite:
        return None
    window = detection_window(row)
    if window and window[0] < right and left < window[1]:
        return Receipt("detection", row["object_key"] or row["source_key"], row["ingested_at"], True)
    return None


def detection_query(local, **window):
    if local:
        join = "LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (d.id, d.observed_at)"
        footprint = "coalesce(e.generated_footprint, d.geom)"
    else:
        join, footprint = "", "d.geom"
    area = window.pop("area")
    return DETECTIONS.format(join=join, spatial=f"AND ST_Intersects({footprint}, {area})", **window)


def batch_detection_query(local):
    if not local:
        return detection_query(local, **BATCH_PASS)
    # Match the effective footprint without hiding either spatial index
    # behind coalesce(). The point is used only while there is no footprint.
    detections = DETECTIONS.format(join="", spatial="AND (d.id, d.observed_at) = (hit.id, hit.observed_at)",
                                  **BATCH_PASS)
    return LOCAL_BATCH_DETECTIONS.format(detections=detections, **BATCH_PASS)


def firms_queries(products, receipts, end, as_of):
    for product in products:
        if product.source == "firms" and not receipts[product.name]:
            # Standard processing runs can cover a pass as soon as it ends.
            eligible = end if product.feed == "firms_sp" else end + GRACE[product.feed]
            if eligible <= as_of:
                yield product.name, eligible


def pass_receipts(db, satellite, start, end, area, as_of, *, local):
    products = PRODUCTS[satellite]
    sources, names = PRODUCT_FILTERS[satellite]
    left, right = start - MATCH_MARGIN, end + MATCH_MARGIN
    receipts = defaultdict(list)
    if as_of < left:
        return tuple(delivery(product, end, as_of, ()) for product in products)
    with db.cursor(row_factory=dict_row) as cursor:
        for row in cursor.execute(GRANULES.format(**SINGLE_PASS), (sources, names, as_of, left, right, area)):
            # Granules can include fire pixels outside a location being queried.
            receipts[row["product"]].append(Receipt("granule", row["object_key"], row["received_at"],
                                                    row["has_fire"] and not local))
        sql = detection_query(local, **SINGLE_PASS)
        for row in cursor.execute(sql, (sources, names, as_of, left - DETECTION_LOOKBACK, right, area)):
            if receipt := detection_receipt(row, satellite, left, right):
                receipts[row["product"]].append(receipt)
        for name, eligible in firms_queries(products, receipts, end, as_of):
            # Existing runs keep a hash of the normalized coverage shape. Only
            # the known public ingest envelope can prove this response applies.
            sql = FIRMS_RUN.format(product="%s", start="%s", end="%s", coverage_key=INDIA_COVERAGE_KEY,
                                   eligible="%s", as_of="%s")
            row = cursor.execute(sql, (name, start, end, INDIA.wkb, eligible, as_of)).fetchone()
            if row:
                receipts[name].append(Receipt("ingest_run", str(row["id"]), row["received_at"], False))
    return tuple(delivery(product, end, as_of, receipts[product.name]) for product in products)


def pass_receipts_batch(db, windows, as_of, *, local):
    """Return deliveries in window order, with one lookup per receipt kind."""
    receipts = [defaultdict(list) for _ in windows]
    active = [i for i, w in enumerate(windows) if as_of >= w.start - MATCH_MARGIN]
    if active:
        sats = [windows[i].satellite for i in active]
        filters = Jsonb([dict(satellite=sat, sources=PRODUCT_FILTERS[sat][0], names=PRODUCT_FILTERS[sat][1])
                         for sat in sorted(set(sats))])
        lefts = [windows[i].start - MATCH_MARGIN for i in active]
        rights = [windows[i].end + MATCH_MARGIN for i in active]
        areas = [windows[i].area for i in active]
        with db.cursor(row_factory=dict_row) as cursor:
            sql = BATCH_WINDOWS.format(query=GRANULES.format(**BATCH_PASS))
            for row in cursor.execute(sql, (filters, active, sats, lefts, rights, areas, as_of)):
                receipts[row["key"]][row["product"]].append(
                    Receipt("granule", row["object_key"], row["received_at"], row["has_fire"] and not local))
            sql = BATCH_WINDOWS.format(query=batch_detection_query(local))
            lower = [left - DETECTION_LOOKBACK for left in lefts]
            for row in cursor.execute(sql, (filters, active, sats, lower, rights, areas, as_of)):
                key = row["key"]
                w = windows[key]
                if receipt := detection_receipt(row, w.satellite, w.start - MATCH_MARGIN, w.end + MATCH_MARGIN):
                    receipts[key][row["product"]].append(receipt)
            runs = []
            for i in active:
                w = windows[i]
                runs.extend((i, name, w.start, w.end, eligible)
                            for name, eligible in firms_queries(PRODUCTS[w.satellite], receipts[i], w.end, as_of))
            if runs:
                sql = BATCH_FIRMS_RUN.format(coverage_key=INDIA_COVERAGE_KEY, query=FIRMS_RUN.format(
                    product="w.product", start="w.start_at", end="w.end_at", coverage_key="s.coverage_key",
                    eligible="w.eligible", as_of="s.as_of",
                ))
                for row in cursor.execute(sql, (INDIA.wkb, as_of, *map(list, zip(*runs)))):
                    receipts[row["key"]][row["product"]].append(
                        Receipt("ingest_run", str(row["id"]), row["received_at"], False))
    return [tuple(delivery(p, w.end, as_of, receipts[i][p.name]) for p in PRODUCTS[w.satellite])
            for i, w in enumerate(windows)]


def delivery(product, end, as_of, receipts):
    due = end + GRACE[product.feed]
    if not receipts:
        return Delivery(product, due, "pending" if as_of < due else "missed", None, None)
    best = min(receipts, key=lambda r: (not r.has_fire, r.kind != "granule", r.received_at, r.key))
    keys = tuple(sorted({r.key for r in receipts if r.kind == "granule"})) if product.feed == "noaa_nodd" else ()
    return Delivery(product, due, "received_with_fire" if best.has_fire else "received_no_fire",
                    best, min(r.received_at for r in receipts), keys)


def inventory_orbit(row):
    element = parse_element(row["omm"])
    node = row["ascending_node"]
    period = timedelta(minutes=2 * math.pi / element.record.no_kozai)
    return Orbit(element, row["orbit_number"], node, ascending_node(element, node + period, period))


def local_window(row, area, orbit, coarse_point):
    left, right = row["pass_start"], row["pass_end"]
    if isinstance(area, Point):
        scan = local_scan(orbit, area.x, area.y, left - MATCH_MARGIN, right + MATCH_MARGIN,
                          coarse_point=coarse_point)
        if scan:
            return scan.start, scan.end, scan.confidence, area
        return None
    intersections = [(start, end, area.intersection(strip))
                     for start, end, strip in regional_swath_slices(orbit, left, right) if area.intersects(strip)]
    if intersections:
        first, last = intersections[0][0], intersections[-1][1]
        age = max(abs(first - orbit.element.epoch), abs(last - orbit.element.epoch))
        return first, last, element_confidence(age), unary_union([clip for _, _, clip in intersections])
    return None


def validate_window(area, start, end, as_of):
    if not all(t.utcoffset() is not None for t in (start, end, as_of)) or not timedelta(0) < end - start <= timedelta(days=31):
        raise ValueError("Use an aware time range of up to 31 days")
    if not isinstance(area, (Point, Polygon)) or area.is_empty or not area.is_valid or not INDIA.covers(area):
        raise ValueError("Use a valid WGS 84 point or polygon inside the India ingest envelope")


def local_windows(inventory, area, start, end, orbits, coarse_point=None):
    for row in inventory:
        pass_id = row["id"]
        if pass_id not in orbits:
            orbits[pass_id] = inventory_orbit(row)
        cache = partial(coarse_point, pass_id) if coarse_point is not None else None
        window = local_window(row, area, orbits[pass_id], cache)
        if window and window[0] < end and start < window[1]:
            begins, ends, confidence, covered_area = window
            yield row, confidence, ReceiptWindow(row["satellite"], begins, ends, covered_area.wkb)


def pass_evidence(row, confidence, window, deliveries, as_of):
    due = max(d.due_at for d in deliveries if d.product.feed != "firms_sp")
    if any(d.state == "received_with_fire" for d in deliveries):
        status = "observed_with_fire"
    elif any(d.state == "received_no_fire" for d in deliveries):
        status = "observed_with_no_fire_detected"
    else:
        status = "not_yet_due" if as_of < due else "data_not_received"
    return PassEvidence(row["id"], window.satellite, row["instrument"], window.start, window.end,
                        confidence, status, due, deliveries)


def pass_order(evidence):
    return evidence.starts_at, evidence.pass_id


def expected_passes(db, area: Point | Polygon, start: datetime, end: datetime, as_of: datetime, *,
                    satellites=BY_NAME, inventory=None) -> list[PassEvidence]:
    """Return private evidence for a WGS 84 point or small polygon in the India envelope.

    The interval is half-open and bounded to 31 days. Polygon scan windows are
    rounded outward to the orbit model's 20-second sampling grid.
    Preloaded inventory must match the area, interval and satellites.
    """
    validate_window(area, start, end, as_of)
    if inventory is None:
        inventory = inventory_rows(db, start, end, satellites, area)
    passes = []
    for row, confidence, w in local_windows(inventory, area, start, end, {}):
        deliveries = pass_receipts(db, w.satellite, w.start, w.end, w.area, as_of, local=True)
        passes.append(pass_evidence(row, confidence, w, deliveries, as_of))
    return sorted(passes, key=pass_order)


def expected_passes_batch(db, windows, as_of, *, inventory):
    """Resolve preloaded inventory and evidence for all location windows."""
    orbits = {}

    @lru_cache(maxsize=8192)
    def coarse_point(pass_id, instant):
        return ground_point(orbits[pass_id].element, instant)

    candidates = []
    for key, (start, end, area) in windows.items():
        validate_window(area, start, end, as_of)
        candidates.extend((key, row, confidence, window)
                          for row, confidence, window in local_windows(
                              inventory[key], area, start, end, orbits, coarse_point,
                          ))
    deliveries = pass_receipts_batch(db, [item[3] for item in candidates], as_of, local=True)
    passes = {key: [] for key in windows}
    for (key, row, confidence, window), receipts in zip(candidates, deliveries, strict=True):
        passes[key].append(pass_evidence(row, confidence, window, receipts, as_of))
    for evidence in passes.values():
        evidence.sort(key=pass_order)
    return passes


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
