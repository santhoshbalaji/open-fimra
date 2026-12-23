"""Name the forest beat, range and division of each fire page. Off unless a private forest file is set.

The Forest Survey of India has not given permission to put its layers on the internet. Leave this off on a public host
until it does. The output holds names only, never a boundary.
"""

import os
from collections import defaultdict

from osgeo import gdal, ogr

from publication_feed import catalogue_refs
from publication_files import digest, read_json, write_json

SCHEMA = 1
INDEX = "forest/index.json"
NAMES = ("beat", "range", "division", "forest")
SOURCE = {
    "id": "fsi_forest_units", "dataset": "Forest beats and recorded forest areas",
    "terms": "Reproduction needs the written permission of the Forest Survey of India",
    "url": "https://fsi.nic.in/copyright-policy", "credit": "Forest names: Forest Survey of India.",
    "use": "Names of the forest beat, range and division at the position of a fire. No boundary is published.",
}


def file_identity(path):
    info = path.stat()
    return digest([SCHEMA, path.name, info.st_size, info.st_mtime_ns])


def units_at(layer, location):
    """Join the records at one position. The beat file and the recorded forest areas overlap."""
    point = ogr.Geometry(ogr.wkbPoint)
    point.AddPoint_2D(*location)
    layer.SetSpatialFilter(point)
    found = {}
    # The record with the most names comes first, so the names belong together.
    records = [feature for feature in layer if feature.GetGeometryRef().Intersects(point)]
    records.sort(key=lambda feature: -sum(feature.GetField(name) is not None for name in NAMES))
    for feature in records:
        for name in NAMES:
            if value := feature.GetField(name):
                found.setdefault(name, value)
        if feature.GetField("recorded"):
            found["recorded"] = True
    return found


def forest_units(root, work, catalogue, path):
    """Look up every current fire once, and again only after it moves or the forest file changes."""
    identity, saved = file_identity(path), work / "forest-units.json"
    earlier = read_json(saved) if saved.is_file() else {}
    known = earlier["fires"] if earlier.get("identity") == identity else {}
    fires = {}
    with gdal.ExceptionMgr(useExceptions=True), gdal.OpenEx(str(path), gdal.OF_VECTOR) as data:
        layer = data.GetLayer(0)
        for event, entry in catalogue_refs(root, catalogue)["current"].items():
            location = list(entry[2])
            kept = known.get(event)
            fires[event] = kept if kept and kept[0] == location else [location, units_at(layer, location)]
    if fires != known:
        temporary = saved.with_name(f".{saved.name}")
        write_json(temporary, {"identity": identity, "fires": fires})
        os.replace(temporary, saved)
    return {event: found for event, (_, found) in fires.items() if found}


def write_forest(output, units):
    shards = defaultdict(dict)
    for event, found in sorted(units.items()):
        # The last letter of an ID has only eight values. The one before it has 32.
        shards[event[-2]][event] = found
    paths = {}
    for key, fires in sorted(shards.items()):
        name = f"forest/{key}.json"
        output.put(name, 60_000, {"schema_version": SCHEMA, "fires": fires})
        paths[key] = output.files[name]["path"]
    output.put(INDEX, 10_000, {"schema_version": SCHEMA, "credit": SOURCE["credit"], "source_url": SOURCE["url"], "fires": paths})
