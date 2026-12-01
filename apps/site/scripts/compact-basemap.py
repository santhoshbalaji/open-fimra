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
parser.add_argument("natural_earth", type=Path, help="Directory containing the Natural Earth 1:10m physical GeoJSON files")
parser.add_argument("output", type=Path)
parser.add_argument("--landscapes", type=Path, help="Design v4 landscape imagery directory")
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)


def read(name):
    return json.loads((args.reference_public / name).read_text())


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

# Colour the projected ETOPO relief inside the original frame. Transparency
# blends it into the wider physical vectors without an inland or ocean seam.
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


def feather(image, fraction):
    width, height = image.size
    x = np.minimum(np.arange(width), np.arange(width)[::-1])[None, :]
    y = np.minimum(np.arange(height), np.arange(height)[::-1])[:, None]
    edge = np.minimum(np.minimum(x, y) / (min(width, height) * fraction), 1)
    image.putalpha(Image.fromarray(np.rint(edge * np.asarray(image.getchannel("A"))).astype("uint8")))
    return image


relief = v[:, :, None] - 180
for theme, ground, sea in (("light", [239, 236, 227], [205, 224, 232]),
                           ("dark", [24, 37, 44], [8, 18, 24])):
    delta = relief * land * .61 if theme == "light" else np.abs(relief) * land * .53
    rgb = ground * land + sea * (1 - land) + delta + np.abs(relief) * (1 - land) * .065
    image = Image.fromarray(np.clip(rgb, 0, 255).astype("uint8")).convert("RGBA")
    feather(image, .08).save(args.output / f"etopo-{theme}.webp", quality=54, method=6)
write("etopo-placement.json", coordinates)

if args.landscapes:
    for landscape in ("satpura", "nilgiris", "lushai"):
        for layer, size, quality in (("relief-light", 1536, 70), ("relief-dark", 1536, 70), ("tree-light", 960, 62)):
            image = Image.open(args.landscapes / f"{landscape}-{layer}.webp").convert("RGBA")
            image.thumbnail((size, size), Image.Resampling.LANCZOS)
            name = layer if layer != "tree-light" else "tree"
            feather(image, .1).save(args.output / f"{landscape}-{name}.webp", quality=quality, alpha_quality=65, method=6)
