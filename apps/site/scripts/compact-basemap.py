"""Simplify the Natural Earth physical features used by the Fire Map."""

import argparse
import json
from pathlib import Path

import shapely

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("natural_earth", type=Path, help="Directory containing the Natural Earth 1:10m physical GeoJSON files")
parser.add_argument("output", type=Path)
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)


def write(name, data):
    (args.output / name).write_text(json.dumps(data, separators=(",", ":")) + "\n")


features = []
frame = shapely.box(43, -8, 122, 52)
focus = shapely.box(65, 4, 101, 40)
for layer, tolerance in (("land", .016), ("rivers", .028), ("lakes", .018)):
    name = "rivers_lake_centerlines" if layer == "rivers" else layer
    source = json.loads((args.natural_earth / f"ne_10m_{name}.geojson").read_text())
    polygon = layer in ("land", "lakes")
    for feature in source["features"]:
        shape = shapely.from_geojson(json.dumps(feature["geometry"]))
        if not frame.intersects(shape):
            continue
        clipped = shapely.make_valid(shape).intersection(frame)
        for geometry in shapely.get_parts(clipped):
            in_focus = geometry.intersects(focus)
            if polygon and (geometry.geom_type != "Polygon" or geometry.area < (.008 if in_focus else .035)):
                continue
            if not polygon and (geometry.geom_type != "LineString" or geometry.length < (.25 if in_focus else .8)):
                continue
            simplified = shapely.set_precision(geometry.simplify(tolerance if in_focus else tolerance * 3), .001)
            if simplified.is_empty:
                continue
            if polygon:
                simplified = shapely.orient_polygons(simplified)
            features.append({
                "type": "Feature", "properties": {"layer": layer},
                "geometry": json.loads(shapely.to_geojson(simplified)),
            })
write("physical.json", {"type": "FeatureCollection", "features": features})
