"""Derive small web assets from the 0.6 reference build's public directory."""

import argparse
import json
import math
from pathlib import Path

import numpy as np
import shapely
from PIL import Image, ImageDraw

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("reference_public", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)


def read(name):
    return json.loads((args.reference_public / name).read_text())


def write(name, data):
    (args.output / name).write_text(json.dumps(data, separators=(",", ":")) + "\n")


features = []
for layer, tolerance in (("land", .016), ("coastline", .018), ("rivers", .028), ("lakes", .018)):
    for feature in read(f"{layer}.geojson")["features"]:
        geometry = shapely.from_geojson(json.dumps(feature["geometry"]))
        if layer == "rivers" and geometry.length < .25:
            continue
        if layer in ("land", "lakes") and geometry.area < .008:
            continue
        simplified = shapely.set_precision(geometry.simplify(tolerance), .001)
        if not simplified.is_empty:
            if layer in ("land", "lakes"):
                simplified = shapely.orient_polygons(simplified)
            features.append({
                "type": "Feature", "properties": {"layer": layer},
                "geometry": json.loads(shapely.to_geojson(simplified)),
            })
write("physical.json", {"type": "FeatureCollection", "features": features})

# Colour the same projected ETOPO relief for both themes. The full image
# covers a small national extent, with the same land mask as the vectors.
shade = Image.open(args.reference_public / "hillshade.png").convert("L")
shade.thumbnail((940, 940), Image.Resampling.LANCZOS)
v = np.asarray(shade, dtype=float)
height, width = v.shape
coordinates = read("hillshade.json")["coordinates"]
west, north = coordinates[0]
east, south = coordinates[2]


def mercator(lat):
    return math.asinh(math.tan(math.radians(lat)))


def pixels(ring):
    return [((lon - west) / (east - west) * width,
             (mercator(north) - mercator(lat)) / (mercator(north) - mercator(south)) * height)
            for lon, lat in ring]


mask = Image.new("L", shade.size)
draw = ImageDraw.Draw(mask)
for feature in features:
    if feature["properties"]["layer"] != "land":
        continue
    geom = feature["geometry"]
    for exterior, *holes in ([geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]):
        draw.polygon(pixels(exterior), fill=255)
        for hole in holes:
            draw.polygon(pixels(hole), fill=0)
land = np.asarray(mask)[:, :, None] / 255
x = np.minimum(np.arange(width), np.arange(width)[::-1])[None, :]
y = np.minimum(np.arange(height), np.arange(height)[::-1])[:, None]
edge = np.minimum(np.minimum(x, y) / 16, 1)[:, :, None]
relief = (v[:, :, None] - 180) * edge
for theme, ground, sea in (("light", [239, 236, 227], [205, 224, 232]),
                           ("dark", [24, 37, 44], [8, 18, 24])):
    delta = relief * land * .61 if theme == "light" else np.abs(relief) * land * .53
    rgb = ground * land + sea * (1 - land) + delta + np.abs(relief) * (1 - land) * .065
    Image.fromarray(np.clip(rgb, 0, 255).astype("uint8")).save(
        args.output / f"etopo-{theme}.webp", quality=54, method=6)
write("etopo-placement.json", coordinates)
