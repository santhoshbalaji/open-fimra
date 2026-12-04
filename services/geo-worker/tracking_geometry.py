"""Metric projection for the calibrated footprint algorithm."""

import math

import numpy as np
from pyproj import Transformer
from pyproj.enums import TransformDirection
from shapely import MultiPolygon, box, from_wkb, get_parts, make_valid, normalize, transform

PROJECTION = Transformer.from_crs(
    "EPSG:4326", "+proj=lcc +lat_1=12 +lat_2=32 +lat_0=22 +lon_0=80 +datum=WGS84 +units=m", always_xy=True
)

def projected(wkb):
    if wkb is None:
        return None
    shape = from_wkb(wkb)
    if not shape.is_valid:
        shape = make_valid(shape)
    if shape.is_empty or shape.geom_type not in {"Polygon", "MultiPolygon"}:
        return None
    shape = transform(shape, PROJECTION.transform, interleaved=False)
    if not shape.is_valid or shape.is_empty or not all(map(math.isfinite, shape.bounds)):
        return None
    return shape


def inverse(x, y):
    return PROJECTION.transform(x, y, direction=TransformDirection.INVERSE)


def geographic_union(shape):
    """Keep the projected union's vertices and split rings crossing the dateline."""
    geometry = transform(shape, inverse, interleaved=False)
    if geometry.bounds[2] - geometry.bounds[0] > 180:
        east = transform(geometry, lambda x, y: (np.where(x < 0, x + 360, x), y), interleaved=False)
        parts = [east.intersection(box(0, -90, 180, 90)),
                 transform(east.intersection(box(180, -90, 360, 90)),
                           lambda x, y: (x - 360, y), interleaved=False)]
    else:
        parts = [geometry]

    def polygons(part):
        if part.geom_type == "Polygon":
            if not part.is_empty:
                yield part
        elif part.geom_type in {"MultiPolygon", "GeometryCollection"}:
            for component in get_parts(part):
                yield from polygons(component)

    area = normalize(MultiPolygon([polygon for part in parts for polygon in polygons(make_valid(part))]))
    if area.is_empty or not area.is_valid:
        raise ValueError("The projected pass union did not produce a valid geographic footprint")
    return area
