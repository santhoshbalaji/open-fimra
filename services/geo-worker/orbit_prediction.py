"""Predict SGP4 ground tracks, regional pass bounds and local scan windows."""

import math
from dataclasses import dataclass
from datetime import datetime, timedelta

from sgp4.api import SGP4_ERRORS, jday
from sgp4.propagation import gstime
from shapely.geometry import Polygon, box

from orbit_elements import MAX_AGE, Element, element_confidence

EARTH_KM = 6371.0088
WGS84_A = 6378.137
WGS84_E2 = 0.00669437999014
EARTH_ROTATION = 7.292115e-5  # rad/s
INDIA_BOUNDS = (66, 5, 100, 39)  # matches the public ingestion envelope
INDIA = box(*INDIA_BOUNDS)
STEP = timedelta(seconds=20)
NODE_TOLERANCE = timedelta(seconds=1)
MODEL = "sgp4-swath-v1"


@dataclass(frozen=True)
class Swath:
    left_km: float
    right_km: float
    pixel_m: float
    scan_seconds: float


SWATHS = {
    "VIIRS": Swath(1520, 1520, 375, 1.7864),
    "MODIS": Swath(1165, 1165, 1000, 60 / 20.3),
    # SLSTR nadir is asymmetric. Its descending daytime swath extends
    # farther west; the same side of the spacecraft is east when ascending.
    "SLSTR": Swath(500, 900, 1000, 0.3),
}


@dataclass(frozen=True)
class Orbit:
    element: Element
    number: int
    node: datetime
    next_node: datetime

    @property
    def satellite(self):
        return self.element.satellite

    @property
    def id(self):
        return self.satellite.pass_id(self.number)

    @property
    def limits(self):
        epoch = self.element.epoch
        stop = min(self.next_node, self.satellite.retired or self.next_node)
        return max(self.node, epoch - MAX_AGE), min(stop, epoch + MAX_AGE)


@dataclass(frozen=True)
class TrackPoint:
    lon: float  # radians
    lat: float
    heading: float
    altitude: float  # km


@dataclass(frozen=True)
class Scan:
    pass_id: str
    time: datetime
    start: datetime
    end: datetime
    day_night: str
    scan_angle_deg: float
    cross_track_km: float
    scan_m: float
    track_m: float
    element_age_hours: float
    confidence: str


@dataclass(frozen=True)
class RegionPass:
    orbit: Orbit
    start: datetime
    end: datetime
    bounds: tuple

    @property
    def age(self):
        return max(abs(instant - self.orbit.element.epoch) for instant in (self.start, self.end))


def propagate(element, instant):
    jd, fraction = jday(instant.year, instant.month, instant.day,
                       instant.hour, instant.minute, instant.second + instant.microsecond / 1e6)
    error, position, velocity = element.record.sgp4(jd, fraction)
    if error:
        raise ValueError(f"{element.satellite.name} GP epoch {element.epoch}: {SGP4_ERRORS[error]}")
    return jd + fraction, position, velocity


def ascending_node(element, estimate, period):
    """Refine a mean-motion estimate to the TEME south-to-north crossing."""
    lo, hi = estimate - period / 5, estimate + period / 5
    if not propagate(element, lo)[1][2] < 0 < propagate(element, hi)[1][2]:
        raise ValueError(f"Cannot bracket {element.satellite.name} ascending node near {estimate}")
    while (hi - lo).total_seconds() > 0.0002:
        mid = lo + (hi - lo) / 2
        if propagate(element, mid)[1][2] >= 0:
            hi = mid
        else:
            lo = mid
    return lo + (hi - lo) / 2


def orbits(elements, start, end):
    """Choose the closest GP epoch per physical orbit, independently of query date edges."""
    # At duplicate epochs prefer the latest numbered element set. Resolve
    # provider ties deterministically even if sets arrived in another order.
    unique = {}
    for element in sorted(elements, key=lambda e: (e.epoch, e.fields["ELEMENT_SET_NO"], e.digest)):
        unique[element.epoch] = element
    ordered = list(unique.values())
    selected = {}
    for i, element in enumerate(ordered):
        epoch, record = element.epoch, element.record
        period = timedelta(seconds=2 * math.pi * 60 / record.no_kozai)
        # Bound work to orbits close to this element's nearest-epoch interval.
        # The one-period overlap lets adjacent sets compete for the same orbit.
        left = max(start, epoch - MAX_AGE)
        right = min(end, epoch + MAX_AGE)
        if i:
            left = max(left, epoch - (epoch - ordered[i - 1].epoch) / 2 - period)
        if i + 1 < len(ordered):
            right = min(right, epoch + (ordered[i + 1].epoch - epoch) / 2 + period)
        if left >= right:
            continue
        phase = (record.mo + record.argpo) % (2 * math.pi) / (2 * math.pi)
        node = ascending_node(element, epoch - phase * period, period)
        rev = element.revolution_at_epoch
        # Providers often place an epoch exactly on the ascending node, which is
        # then counted in the revolution that starts there. Rounding can put
        # our node just after such an epoch, so allow a small difference.
        # Otherwise two element sets number the same physical orbit differently.
        if node > epoch + NODE_TOLERANCE:
            node = ascending_node(element, node - period, period)
        first, last = math.floor((left - node) / period) - 1, math.ceil((right - node) / period)
        for offset in range(first, last):
            center = node + (offset + 0.5) * period
            age = abs(center - epoch)
            rank = (age, -i)
            if rev + offset not in selected or rank < selected[rev + offset][0]:
                selected[rev + offset] = rank, element, node + offset * period, period

    for number, (_, element, estimate, period) in sorted(selected.items()):
        node = ascending_node(element, estimate, period)
        next_node = ascending_node(element, estimate + period, period)
        orbit = Orbit(element, number, node, next_node)
        left, right = orbit.limits
        if max(left, start) < min(right, end):
            yield orbit


def ground_point(element, instant):
    jd, (x, y, z), (vx, vy, vz) = propagate(element, instant)
    # TEME to rotating Earth with GMST and UTC as UT1. Polar motion is small
    # compared with the GP and nominal swath uncertainty for this application.
    inertial_lon = math.atan2(y, x)
    lon = (inertial_lon - gstime(jd) + math.pi) % (2 * math.pi) - math.pi
    horizontal = math.hypot(x, y)
    # Bowring's closed-form WGS84 latitude and altitude.
    b = WGS84_A * math.sqrt(1 - WGS84_E2)
    theta = math.atan2(z * WGS84_A, horizontal * b)
    lat = math.atan2(z + WGS84_E2 / (1 - WGS84_E2) * b * math.sin(theta)**3,
                     horizontal - WGS84_E2 * WGS84_A * math.cos(theta)**3)
    altitude = (horizontal * math.cos(lat) + z * math.sin(lat)
                - WGS84_A * math.sqrt(1 - WGS84_E2 * math.sin(lat)**2))
    along_east = -vx * math.sin(inertial_lon) + vy * math.cos(inertial_lon) - EARTH_ROTATION * horizontal
    along_north = (vz * math.cos(lat)
                   - (vx * math.cos(inertial_lon) + vy * math.sin(inertial_lon)) * math.sin(lat))
    return TrackPoint(lon, lat, math.atan2(along_east, along_north), altitude)


def offset_point(point, km):
    heading = point.heading + math.pi / 2
    angle = km / EARTH_KM
    lat = math.asin(math.sin(point.lat) * math.cos(angle)
                    + math.cos(point.lat) * math.sin(angle) * math.cos(heading))
    lon = point.lon + math.atan2(math.sin(heading) * math.sin(angle) * math.cos(point.lat),
                                 math.cos(angle) - math.sin(point.lat) * math.sin(lat))
    return (math.degrees(lon) + 180) % 360 - 180, math.degrees(lat)


def samples(start, end):
    instant = start
    while instant < end:
        yield instant
        instant += STEP
    yield end


def regional_swath_slices(orbit, start, end):
    """Sample strips of the nominal swath near the India envelope."""
    swath = SWATHS[orbit.satellite.instrument]
    west, south, east, north = INDIA_BOUNDS
    previous = None
    for instant in samples(start, end):
        point = ground_point(orbit.element, instant)
        lon, lat = math.degrees(point.lon), math.degrees(point.lat)
        scan_line = None
        # At these latitudes 25 degrees covers the widest swath and
        # the distance traveled in a sample interval.
        if west - 25 <= lon <= east + 25 and south - 25 <= lat <= north + 25:
            width = swath.left_km + swath.right_km
            segments = math.ceil(width / 250)
            scan_line = tuple(offset_point(point, -swath.left_km + width * i / segments)
                              for i in range(segments + 1))
        if previous and scan_line:
            previous_time, previous_line = previous
            yield previous_time, instant, Polygon(previous_line + scan_line[::-1])
        previous = (instant, scan_line) if scan_line else None


def regional_pass(orbit):
    """Envelope of the swept swath intersected with the configured India box."""
    bounds, first, last = None, None, None
    for previous_time, instant, strip in regional_swath_slices(orbit, *orbit.limits):
        clipped = INDIA.intersection(strip)
        if not clipped.is_empty:
            first, last = first or previous_time, instant
            x0, y0, x1, y1 = clipped.bounds
            if bounds:
                x0, y0 = min(x0, bounds[0]), min(y0, bounds[1])
                x1, y1 = max(x1, bounds[2]), max(y1, bounds[3])
            bounds = x0, y0, x1, y1
    if bounds and bounds[0] < bounds[2] and bounds[1] < bounds[3]:
        return RegionPass(orbit, first, last, bounds)
    return None


def sky_light(instant, lon, lat):
    """NOAA fractional-year approximation, geometric solar elevation at the location."""
    hours = instant.hour + instant.minute / 60 + instant.second / 3600
    year_angle = 2 * math.pi / 365.2425 * (instant.timetuple().tm_yday - 1 + (hours - 12) / 24)
    c, s = math.cos(year_angle), math.sin(year_angle)
    c2, s2 = math.cos(2 * year_angle), math.sin(2 * year_angle)
    minutes = 229.18 * (0.000075 + 0.001868*c - 0.032077*s - 0.014615*c2 - 0.040849*s2)
    declination = (0.006918 - 0.399912*c + 0.070257*s - 0.006758*c2 + 0.000907*s2
                   - 0.002697*math.cos(3 * year_angle) + 0.00148*math.sin(3 * year_angle))
    hour_angle = (hours - 12) * math.pi / 12 + lon + math.radians(minutes / 4)
    daylight = math.sin(lat) * math.sin(declination) + math.cos(lat) * math.cos(declination) * math.cos(hour_angle)
    return "day" if daylight >= 0 else "night"


def pixel_geometry(instrument, altitude, distance):
    swath = SWATHS[instrument]
    angle = abs(distance) / EARTH_KM
    radius = EARTH_KM + altitude
    scan = math.atan2(EARTH_KM * math.sin(angle), radius - EARTH_KM * math.cos(angle))
    slant = math.hypot(EARTH_KM * math.sin(angle), radius - EARTH_KM * math.cos(angle))
    incidence = scan + angle
    along = swath.pixel_m * slant / altitude
    across = along / math.cos(incidence)
    scan_deg = math.degrees(scan)
    if instrument == "VIIRS":
        # Across-scan sample aggregation using the I-band zones in the NOAA
        # geolocation ATBD, also used by the NODD ingestion footprint model.
        across *= (3 if scan_deg < 31.75 else 2 if scan_deg < 44.70 else 1) / 3
    return math.copysign(scan_deg, distance), across, along


def local_scan(orbit, longitude, latitude, start=None, end=None, *, coarse_point=None):
    """Nearest scan at a point in this orbit; seconds-wide local window.

    Optional bounds accelerate matching against a known acquisition interval.
    Callers should pad those bounds to leave the minimum in the interior.
    A caller can supply cached ground points for the coarse samples.
    """
    first, last = orbit.limits
    # Look beyond the node to distinguish a local minimum on either side.
    # Only emit the scan in the orbit and GP age interval that owns it.
    start = max(first - STEP, start or first - STEP)
    end = min(last + STEP, end or last + STEP)
    if start >= end:
        return None
    lon, lat = math.radians(longitude), math.radians(latitude)
    cos_lat = math.cos(lat)

    def separation(p):
        # Haversine distance surrogate, with stable precision near nadir.
        return math.sin((p.lat - lat) / 2)**2 + math.cos(p.lat) * cos_lat * math.sin((p.lon - lon) / 2)**2

    def point(instant):
        return ground_point(orbit.element, instant)

    # Select the best coarse sample, then refine the interior minimum.
    coarse_point = coarse_point or point
    closest = min(samples(start, end), key=lambda instant: separation(coarse_point(instant)))
    lo, hi = max(start, closest - STEP), min(end, closest + STEP)
    while (hi - lo).total_seconds() > 0.01:
        third = (hi - lo) / 3
        a, b = lo + third, hi - third
        if separation(point(a)) < separation(point(b)):
            hi = b
        else:
            lo = a
    instant = lo + (hi - lo) / 2
    if not first <= instant < last or min(instant - start, end - instant) < timedelta(seconds=0.01):
        return None

    p = point(instant)
    distance = 2 * EARTH_KM * math.asin(math.sqrt(min(1, separation(p))))
    bearing = math.atan2(math.sin(lon - p.lon) * cos_lat,
                         math.cos(p.lat) * math.sin(lat) - math.sin(p.lat) * cos_lat * math.cos(lon - p.lon))
    distance = math.copysign(distance, math.sin(bearing - p.heading))
    instrument = orbit.satellite.instrument
    swath = SWATHS[instrument]
    if not -swath.left_km <= distance <= swath.right_km:
        return None
    scan_angle, across, along = pixel_geometry(instrument, p.altitude, distance)
    margin = timedelta(seconds=swath.scan_seconds / 2)
    age = abs(instant - orbit.element.epoch)
    return Scan(orbit.id, instant, instant - margin, instant + margin, sky_light(instant, lon, lat),
                scan_angle, distance, across, along, age.total_seconds() / 3600, element_confidence(age))
