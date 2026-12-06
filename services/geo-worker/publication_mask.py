"""Load the pinned country view mask used by Fire Map publishing jobs."""

from shapely import prepare
from shapely.geometry import shape

from publication_files import read_json, sha256
from publication_rights import MASK_SHA256


def natural_earth_mask(path):
    if sha256(path) != MASK_SHA256:
        raise ValueError("Country mask checksum differs from the pinned Natural Earth release")
    features = read_json(path)["features"]
    geometry, = (feature["geometry"] for feature in features if feature["properties"]["ADM0_A3"] == "IND")
    mask = shape(geometry)
    if not mask.is_valid or mask.is_empty or mask.geom_type not in {"Polygon", "MultiPolygon"}:
        raise ValueError("Invalid polygon in the country mask")
    prepare(mask)
    return mask
