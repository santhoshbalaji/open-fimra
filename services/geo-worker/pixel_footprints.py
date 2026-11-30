"""Construct WGS 84 satellite footprints from measured or nominal pixel sizes."""

import math

from shapely.affinity import translate
from shapely.geometry import MultiPolygon, Polygon, box

FOOTPRINT_VERSION = "pixel-v1"
REF_GEOMETRY_VERSION = "lsasaf-seviri-v1"
RECTANGLE_METHODS = ("axis-aligned-measured", "axis-aligned-nominal")


def dimension(value, nominal):
    # Allow the full range of sensor footprints, rejecting implausible feed values.
    return value if value is not None and 0 < value <= 25_000 else nominal


def pixel_footprint(lon, lat, instrument, product, scan_m, track_m, azimuth):
    """Return a footprint and method. Azimuth is clockwise from true north."""
    nominal = 375 if instrument == "VIIRS" or product.startswith("VIIRS") else 1000
    width, length = dimension(scan_m, nominal), dimension(track_m, nominal)
    size = "measured" if (width, length) == (scan_m, track_m) else "nominal"

    # WGS 84 meridional and prime vertical radii at the detection point.
    phi = math.radians(lat)
    eccentricity2 = 0.00669437999014
    q = math.sqrt(1 - eccentricity2 * math.sin(phi)**2)
    dx = math.degrees(1 / (6378137 / q * max(math.cos(phi), math.cos(math.radians(89.9)))))
    dy = math.degrees(q**3 / (6378137 * (1 - eccentricity2)))
    try:
        azimuth = float(azimuth)
    except (TypeError, ValueError):
        azimuth = math.nan
    if math.isfinite(azimuth):
        bearing = math.radians(azimuth % 360)
        sin_b, cos_b = math.sin(bearing), math.cos(bearing)
        polygon = Polygon([
            (lon + dx * (s * sin_b + t * cos_b), lat + dy * (s * cos_b - t * sin_b))
            for s, t in [(-width / 2, -length / 2), (width / 2, -length / 2),
                         (width / 2, length / 2), (-width / 2, length / 2)]
        ])
        method = f"scan-azimuth-{size}"
    else:
        polygon = box(lon - width * dx / 2, lat - length * dy / 2,
                      lon + width * dx / 2, lat + length * dy / 2)
        method = f"axis-aligned-{size}"
    west, south, east, north = polygon.bounds
    if west >= -180 and east <= 180 and south >= -90 and north <= 90:
        return MultiPolygon([polygon]), method
    world = box(-180, -90, 180, 90)
    pieces = [translate(polygon, xoff=offset).intersection(world) for offset in (0, 360, -360)]
    return MultiPolygon([piece for piece in pieces if piece.area > 0]), f"{method}-wrapped"
