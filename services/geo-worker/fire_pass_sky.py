"""Sample the NOAA VIIRS Enterprise Cloud Mask at due local pass locations."""

import argparse
import io
import json
import logging
import math
import os
import re
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from itertools import pairwise
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from xml.etree.ElementTree import ParseError

import numpy as np
from defusedxml.common import DefusedXmlException
from defusedxml.ElementTree import fromstring
from psycopg.types.json import Jsonb

METHOD = "noaa-jrr-cloudmask-v1"
PRODUCT = "VIIRS-JRR-CloudMask"
SATELLITES = {"NOAA-20": "n20", "NOAA-21": "n21"}
PLATFORMS = {"n20": "j01", "n21": "n21"}
STATES = ("clear", "cloudy", "unknown")
FIRE_KEY = re.compile(
    r"VIIRS_EFIRE_VIIRSI_EDR/(\d{4}/\d{2}/\d{2})/EFIRE-VIIRSI_v\d+r\d+_(n2[01])"
    r"_s(\d{15})_e(\d{15})_c\d{15}\.nc"
)
# Start with the provider release for which this mapping is documented.
MASK_VERSION = "v3r2"
MAX_GRANULES = 6
MAX_BYTES = 64 << 20
PAGE_BYTES = 256 << 10
COLLECTION_LOCK = 21068
MIN_CLEAR_CONTROLS = 30
MIN_CONTROL_CLEAR_SHARE = 0.5
MAX_ADJACENT_MINUTES = 90
MIN_ADJACENT_PASS_PAIRS = 10
MIN_ADJACENT_SAMPLES_PER_CLASS = 4
MIN_ADJACENT_AGREEMENT = 0.70
LOGGER = logging.getLogger(__name__)


def endpoint(sat):
    return f"https://noaa-nesdis-{sat}-pds.s3.amazonaws.com"


def configured_method(db):
    if os.getenv("FIMRA_FIRE_SKY_APPROVED_METHOD") != METHOD:
        return None
    if db.execute("SELECT 1 FROM fire_pass_sky_validation WHERE method_version = %s", (METHOD,)).fetchone():
        return METHOD
    return None


class S3Object(io.RawIOBase):
    """Seekable, ETag-pinned range reads for HDF5 chunks and metadata."""

    def __init__(self, url, size, etag):
        self.url, self.size, self.etag = url, size, etag
        self.offset = 0
        self.pages = {}

    def tell(self):
        return self.offset

    def seek(self, offset, whence=io.SEEK_SET):
        self.offset = {io.SEEK_SET: 0, io.SEEK_CUR: self.offset, io.SEEK_END: self.size}[whence] + offset
        return self.offset

    def readinto(self, buffer):
        total = 0
        while total < len(buffer) and self.offset < self.size:
            start = self.offset // PAGE_BYTES * PAGE_BYTES
            if start not in self.pages:
                end = min(start + PAGE_BYTES, self.size) - 1
                request = Request(self.url, headers={"Range": f"bytes={start}-{end}", "If-Match": self.etag})
                with urlopen(request, timeout=8) as response:
                    if (response.status != 206
                            or response.headers["Content-Range"] != f"bytes {start}-{end}/{self.size}"):
                        raise OSError("Cloud-mask object did not return the requested range")
                    page = response.read(end - start + 2)
                if len(page) != end - start + 1:
                    raise OSError("Cloud-mask object returned a short range")
                self.pages[start] = page
            page = self.pages[start]
            left = self.offset - start
            length = min(len(page) - left, len(buffer) - total)
            buffer[total:total + length] = page[left:left + length]
            self.offset += length
            total += length
        return total


def mask_object(fire_key):
    match = FIRE_KEY.fullmatch(fire_key)
    if not match:
        return None
    day, sat, start, end = match.groups()
    prefix = f"{PRODUCT}/{day}/JRR-CloudMask_{MASK_VERSION}_{PLATFORMS[sat]}_s{start}_e{end}_c"
    query = urlencode({"list-type": 2, "prefix": prefix})
    with urlopen(f"{endpoint(sat)}/?{query}", timeout=8) as response:
        listing = fromstring(response.read(1 << 20))
    if listing.findtext("{*}IsTruncated") == "true":
        raise ValueError("Cloud-mask listing exceeds the exact granule lookup limit")
    objects = []
    for item in listing.findall("{*}Contents"):
        key = item.findtext("{*}Key", "")
        size = int(item.findtext("{*}Size", "0"))
        etag = item.findtext("{*}ETag")
        if re.fullmatch(re.escape(prefix) + r"\d{15}\.nc", key) and 0 < size <= MAX_BYTES and etag:
            objects.append((key, size, etag))
    if not objects:
        return None
    key, size, etag = max(objects)
    return f"s3://noaa-nesdis-{sat}-pds/{key}", S3Object(f"{endpoint(sat)}/{key}", size, etag)


class CloudMask:
    def __init__(self, dataset):
        self.mask, self.quality = dataset["CloudMask"], dataset["CloudMaskQualFlag"]
        lat, lon = dataset["Latitude"], dataset["Longitude"]
        if (lat.ndim != 2 or not 0 < lat.size <= 768 * 3200
                or any(v.shape != lat.shape for v in (lon, self.mask, self.quality))):
            raise ValueError("Invalid geolocation grid in cloud-mask granule")
        if not np.issubdtype(self.mask.dtype, np.integer) or not np.issubdtype(self.quality.dtype, np.integer):
            raise ValueError("Invalid cloud-mask flag type")
        self.lat = np.asarray(lat, dtype=np.float32)
        self.lon = np.asarray(lon, dtype=np.float32)
        self.valid = (abs(self.lat) <= 90) & (abs(self.lon) <= 180)
        self.lat[~self.valid] = np.inf
        self.lon[~self.valid] = np.inf

    def sample(self, longitude, latitude):
        # India is away from the antimeridian. Use a local tangent plane to
        # find the nearest geolocated centre and test its approximate cell.
        scale = math.cos(math.radians(latitude))
        distance = ((self.lon - longitude) * scale) ** 2 + (self.lat - latitude) ** 2
        distance[~self.valid] = np.inf
        row, col = np.unravel_index(distance.argmin(), distance.shape)
        if distance[row, col] > 0.04**2 or not (0 < row < distance.shape[0] - 1 and 0 < col < distance.shape[1] - 1):
            return None
        left, right = (row, col - 1), (row, col + 1)
        before, after = (row - 1, col), (row + 1, col)
        if not all(self.valid[i] for i in (left, right, before, after)):
            return None
        centre = np.array([self.lon[row, col], self.lat[row, col]])
        across = np.array([self.lon[right] - self.lon[left], self.lat[right] - self.lat[left]]) / 2
        along = np.array([self.lon[after] - self.lon[before], self.lat[after] - self.lat[before]]) / 2
        axes = np.column_stack((across, along))
        # Reject a degenerate transform near swath edges or bow-tie gaps.
        if abs(np.linalg.det(axes)) < 1e-6:
            return None
        offset = np.linalg.solve(axes, np.array([longitude, latitude]) - centre)
        if max(abs(offset)) > 0.49:
            return None
        flag = int(self.mask[row, col])
        sky = {0: "clear", 3: "cloudy"}.get(flag, "unknown") if self.quality[row, col] == 0 else "unknown"
        return float(distance[row, col]), sky


def read_granule(fire_key, locations):
    import h5py

    obj = mask_object(fire_key)
    if obj is None:
        return None, {}
    evidence_key, reader = obj
    with reader, h5py.File(reader, "r") as dataset:
        mask = CloudMask(dataset)
        samples = {location: mask.sample(*location) for location in locations}
    return evidence_key, samples


def lookup_requests(db, requests, as_of, *, collect, approved):
    """Register due opportunities in a batch and return approved point evidence."""
    if not requests:
        return {}
    if collect:
        with db.cursor() as cursor:
            cursor.executemany("""
                INSERT INTO fire_pass_sky
                    (pass_id, longitude, latitude, local_at, fire_granules, method_version, product)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (pass_id, longitude, latitude, method_version) DO NOTHING
            """, [(*point, local_at, list(granules), METHOD, PRODUCT)
                  for point, (local_at, granules) in requests.items() if granules])
    if not approved:
        return {}
    return {
        (r["pass_id"], r["longitude"], r["latitude"]): r for r in db.execute("""
            SELECT s.pass_id, s.longitude, s.latitude, s.sky, s.evidence_key, s.product, s.received_at
            FROM unnest(%s::text[], %s::float8[], %s::float8[]) AS p(pass_id, longitude, latitude)
            JOIN fire_pass_sky s USING (pass_id, longitude, latitude)
            WHERE s.method_version = %s AND s.received_at <= %s
        """, (*map(list, zip(*requests)), approved, as_of))
    }


def sample_requests(requests, read=read_granule):
    """Share each granule read across every requested location."""
    locations = defaultdict(set)
    for row in requests:
        for key in row["fire_granules"]:
            locations[key].add((row["longitude"], row["latitude"]))
    granules = {}
    for key, points in locations.items():
        try:
            granules[key] = read(key, points)
        except (OSError, KeyError, RuntimeError, ValueError, ParseError, DefusedXmlException) as error:
            LOGGER.warning("Cloud-mask read failed for %s (%s)", key, type(error).__name__)
            granules[key] = None, {}
    for row in requests:
        location = row["longitude"], row["latitude"]
        found, available = [], []
        for key in row["fire_granules"]:
            evidence, points = granules[key]
            if evidence:
                available.append(evidence)
                if (sample := points[location]) is not None:
                    found.append((*sample, evidence))
        if len(available) != len(row["fire_granules"]):
            yield None, None
        elif found:
            _, sky, evidence = min(found)
            if len({value for _, value, _ in found}) > 1:
                sky = "unknown"
            yield sky, evidence
        else:
            yield "unknown", min(available)


def collect_due(db):
    if not db.execute("SELECT pg_try_advisory_lock(%s) AS locked", (COLLECTION_LOCK,)).fetchone()["locked"]:
        return 0
    try:
        requests, granules = [], set()
        for row in db.execute("""
            SELECT pass_id, longitude, latitude, fire_granules
            FROM fire_pass_sky
            WHERE method_version = %s AND retry_at <= now()
            ORDER BY retry_at, pass_id, longitude, latitude LIMIT 256
        """, (METHOD,)):
            keys = granules.union(row["fire_granules"])
            if len(keys) <= MAX_GRANULES:
                requests.append(row)
                granules = keys
        results = list(sample_requests(requests))
        with db.transaction(), db.cursor() as cursor:
            cursor.executemany("""
                UPDATE fire_pass_sky
                SET sky = coalesce(%s, 'unknown'), evidence_key = %s,
                    received_at = CASE WHEN %s::text IS NOT NULL THEN now() END,
                    retry_at = CASE WHEN %s::text IS NULL AND requested_at > now() - interval '1 day'
                                    THEN now() + interval '30 minutes' END
                WHERE (pass_id, longitude, latitude, method_version) = (%s, %s, %s, %s)
            """, [(sky, key, key, key, row["pass_id"], row["longitude"], row["latitude"], METHOD)
                  for row, (sky, key) in zip(requests, results, strict=True)])
        return sum(key is not None for _, key in results)
    finally:
        db.execute("SELECT pg_advisory_unlock(%s)", (COLLECTION_LOCK,))


def validation_report(controls, adjacent):
    fire = Counter(sky or "unknown" for sky, _ in controls)
    total = sum(fire.values())
    transitions = Counter()
    distinct = set()
    for earlier, later in adjacent:
        a, b = earlier["sky"] or "unknown", later["sky"] or "unknown"
        transitions[a, b] += 1
        if "unknown" not in (a, b):
            distinct.add((earlier["pass_id"], later["pass_id"]))
    comparable = sum(transitions[a, b] for a in STATES[:2] for b in STATES[:2])
    agreements = sum(transitions[state, state] for state in STATES[:2])
    agreement = agreements / comparable if comparable else None
    adjacent_classes = {state: sum(transitions[state, other] + transitions[other, state] for other in STATES[:2])
                        for state in STATES[:2]}
    passed = (fire["clear"] >= MIN_CLEAR_CONTROLS and fire["cloudy"] == 0
              and fire["clear"] >= total * MIN_CONTROL_CLEAR_SHARE
              and len(distinct) >= MIN_ADJACENT_PASS_PAIRS
              and min(adjacent_classes.values()) >= MIN_ADJACENT_SAMPLES_PER_CLASS
              and agreement is not None and agreement >= MIN_ADJACENT_AGREEMENT)
    return {
        "method_version": METHOD, "product": PRODUCT, "product_release": MASK_VERSION, "passed": passed,
        "thresholds": {
            "min_clear_fire_pixels": MIN_CLEAR_CONTROLS, "max_cloudy_fire_pixels": 0,
            "min_fire_clear_share": MIN_CONTROL_CLEAR_SHARE, "min_distinct_adjacent_pass_pairs": MIN_ADJACENT_PASS_PAIRS,
            "min_adjacent_agreement": MIN_ADJACENT_AGREEMENT, "max_adjacent_minutes": MAX_ADJACENT_MINUTES,
            "min_adjacent_samples_per_class": MIN_ADJACENT_SAMPLES_PER_CLASS,
        },
        "fire_pixels": {state: fire[state] for state in STATES},
        "adjacent_passes": {
            "distinct_comparable_pass_pairs": len(distinct), "comparable_locations": comparable,
            "agreement_share": agreement, "comparable_samples_by_class": adjacent_classes,
            "transitions": {a: {b: transitions[a, b] for b in STATES} for a in STATES},
        },
    }


def validate(db, start, end, limit):
    # Controls are native detection coordinates from the same granules as the
    # requested pass evidence. Reuse each mask for up to two independent pixels.
    controls = db.execute("""
        WITH keys AS (
            SELECT DISTINCT unnest(fire_granules) AS object_key
            FROM fire_pass_sky
            WHERE method_version = %s AND local_at >= %s AND local_at < %s
              AND received_at IS NOT NULL
        )
        SELECT ST_X(d.geom) AS longitude, ST_Y(d.geom) AS latitude, ARRAY[g.object_key] AS fire_granules
        FROM keys k JOIN fire_granule_receipts g ON g.object_key = k.object_key AND g.source = 'noaa_nodd'
        CROSS JOIN LATERAL (
            SELECT geom FROM detections d
            WHERE d.source = g.source AND d.product = g.product AND d.workspace_id IS NULL
              AND d.observed_at >= g.sensing_start AND d.observed_at < g.sensing_end
              AND d.raw->>'object_key' = g.object_key
              AND d.raw->>'FP_FireMask' IN ('7', '8', '9')
            ORDER BY d.source_key LIMIT 2
        ) d
        ORDER BY md5(g.object_key), longitude, latitude LIMIT %s
    """, (METHOD, start, end, limit)).fetchall()
    locations = defaultdict(list)
    for row in db.execute("""
        SELECT pass_id, longitude, latitude, local_at, sky
        FROM fire_pass_sky
        WHERE method_version = %s AND local_at >= %s AND local_at < %s
        ORDER BY local_at, pass_id, longitude, latitude LIMIT 10000
    """, (METHOD, start, end)):
        locations[row["longitude"], row["latitude"]].append(row)
    adjacent = ((a, b) for rows in locations.values() for a, b in pairwise(rows)
                if timedelta(0) < b["local_at"] - a["local_at"] <= timedelta(minutes=MAX_ADJACENT_MINUTES))
    return validation_report(sample_requests(controls), adjacent)


def main():
    from fire_events import connect

    parser = argparse.ArgumentParser(description="Report validation for the NOAA cloud-mask sampling method")
    parser.add_argument("--from", dest="start", required=True, type=datetime.fromisoformat)
    parser.add_argument("--to", dest="end", required=True, type=datetime.fromisoformat)
    parser.add_argument("--limit", type=int, default=60, help="maximum fire pixels to check (30–120)")
    parser.add_argument("--record", action="store_true", help="record a passing report for operator approval")
    args = parser.parse_args()
    start = args.start.replace(tzinfo=UTC) if args.start.tzinfo is None else args.start.astimezone(UTC)
    end = args.end.replace(tzinfo=UTC) if args.end.tzinfo is None else args.end.astimezone(UTC)
    if not timedelta(0) < end - start <= timedelta(days=31) or not MIN_CLEAR_CONTROLS <= args.limit <= 120:
        parser.error("Choose a nonempty range of at most 31 days and a limit of 30–120")
    with connect() as db:
        report = validate(db, start, end, args.limit)
        report.update(start=start.isoformat(), end=end.isoformat(), fire_pixel_limit=args.limit)
        if args.record and report["passed"]:
            db.execute("""
                INSERT INTO fire_pass_sky_validation (method_version, report) VALUES (%s, %s)
                ON CONFLICT (method_version) DO UPDATE SET validated_at = now(), report = excluded.report
            """, (METHOD, Jsonb(report)))
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
