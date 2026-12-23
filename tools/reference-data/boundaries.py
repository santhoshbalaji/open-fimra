"""Draw Survey of India boundaries as picture tiles for the public Fire Map.

The archives hold pixels only. No boundary shapes leave the reference host.

base    1024 px lossless tiles. Red packs the India and other-land cover, green the
        state and national line, blue the district line. The site colours them.
places  256 px tiles that name the state (red) and district (green, blue) at a pixel.
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
import csv
from io import BytesIO
import json
import math
from pathlib import Path
import sys
import time

import numpy as np
from PIL import Image, ImageDraw
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write
import shapely
from shapely import affinity
from shapely.geometry import shape
from shapely.ops import unary_union

from boundaries_publish import archive_name, labels_name

WORLD = 2 * math.pi * 6378137
BASE_SIZE, PLACE_SIZE = 1024, 256
BASE_ZOOMS, PLACE_ZOOMS = range(2, 13), range(2, 8)
SPLIT_ZOOM = 6
OVERSAMPLE = 2
MARGIN = 8
CREDIT = "Boundaries: Survey of India"
LEVELS = 15


def project(coords):
    lon, lat = coords[:, 0], coords[:, 1]
    y = np.arcsinh(np.tan(np.radians(np.clip(lat, -85, 85)))) * WORLD / (2 * math.pi)
    return np.column_stack([lon * WORLD / 360, y])


def unproject(x, y):
    return x * 360 / WORLD, math.degrees(math.atan(math.sinh(y * 2 * math.pi / WORLD)))


def tile_box(z, x, y, margin=0.0):
    span = WORLD / (1 << z)
    left, top = x * span - WORLD / 2, WORLD / 2 - y * span
    pad = span * margin
    return left - pad, top - span - pad, left + span + pad, top + pad


def read_units(path):
    csv.field_size_limit(sys.maxsize)
    with path.open(newline="") as file:
        rows = csv.reader(file)
        next(rows)
        for level, code, name, state, source, geometry in rows:
            shaped = shapely.transform(shapely.from_wkb(bytes.fromhex(geometry)), project)
            yield level, int(code), name, int(state), source, shapely.make_valid(shaped)


def polygons(geometry):
    return [part for part in shapely.get_parts(shapely.get_parts(geometry)) if part.geom_type == "Polygon"]


def lines(geometry):
    return [part for part in shapely.get_parts(shapely.get_parts(geometry)) if part.geom_type == "LineString"]


def label_point(geometry):
    largest = max(polygons(geometry), key=lambda part: part.area)
    simple = largest.simplify(math.sqrt(largest.area) / 200)
    point = shapely.maximum_inscribed_circle(simple, tolerance=math.sqrt(largest.area) / 100).coords[0]
    lon, lat = unproject(*point)
    return round(lon, 3), round(lat, 3)


def clip(geometry, box):
    if geometry is None or geometry.is_empty:
        return None
    clipped = shapely.clip_by_rect(geometry, *box)
    return None if clipped.is_empty else clipped


def pixels(coords, box, scale):
    return [((x - box[0]) * scale, (box[3] - y) * scale) for x, y in coords]


def fill(geometry, box, size):
    image = Image.new("L", (size, size))
    draw = ImageDraw.Draw(image)
    scale = size / (box[2] - box[0])
    for part in polygons(geometry):
        draw.polygon(pixels(part.exterior.coords, box, scale), fill=255)
        for hole in part.interiors:
            draw.polygon(pixels(hole.coords, box, scale), fill=0)
    return image


def stroke(image, geometry, box, width):
    draw = ImageDraw.Draw(image)
    scale = image.width / (box[2] - box[0])
    for part in lines(geometry):
        points = pixels(part.coords, box, scale)
        if len(points) > 1:
            draw.line(points, fill=255, width=width, joint="curve")


def lossless(image):
    with BytesIO() as output:
        image.save(output, format="WEBP", lossless=True, method=4, exact=True)
        return output.getvalue()


def widths(z):
    # Stroke widths in tile pixels. The site shows two tile pixels for each CSS pixel.
    return (2, 3, 1) if z <= 4 else (3, 5, 2) if z <= 7 else (3, 6, 3)


def base_tile(z, x, y, layers):
    box = tile_box(z, x, y)
    drawn = BASE_SIZE * OVERSAMPLE
    tolerance = 0.35 * (box[2] - box[0]) / BASE_SIZE
    if z == max(BASE_ZOOMS):
        tolerance /= 4

    def cover(name):
        geometry = layers.get(name)
        if geometry is None:
            return np.zeros((BASE_SIZE, BASE_SIZE), dtype=np.uint8)
        image = fill(shapely.simplify(geometry, tolerance), box, drawn).reduce(OVERSAMPLE)
        return np.rint(np.asarray(image) * (LEVELS / 255)).astype(np.uint8)

    state_width, country_width, district_width = (width * OVERSAMPLE for width in widths(z))
    administrative = Image.new("L", (drawn, drawn))
    for name, width in (("states", state_width), ("country", country_width)):
        if name in layers:
            stroke(administrative, shapely.simplify(layers[name], tolerance), box, width)
    district = Image.new("L", (drawn, drawn))
    if "districts" in layers:
        stroke(district, shapely.simplify(layers["districts"], tolerance), box, district_width)
    packed = np.empty((BASE_SIZE, BASE_SIZE, 3), dtype=np.uint8)
    packed[..., 0] = cover("india") * 16 + cover("other")
    # Sixteen steps are enough for a smooth edge and compress far better.
    for channel, image in ((1, administrative), (2, district)):
        packed[..., channel] = np.rint(np.asarray(image.reduce(OVERSAMPLE)) / 17).astype(np.uint8) * 17
    return lossless(Image.fromarray(packed))


def children(z, x, y):
    return [(z + 1, 2 * x + dx, 2 * y + dy) for dy in (0, 1) for dx in (0, 1)]


def clipped_layers(layers, z, x, y):
    box = tile_box(z, x, y, MARGIN / BASE_SIZE)
    found = {name: clip(geometry, box) for name, geometry in layers.items()}
    return {name: geometry for name, geometry in found.items() if geometry is not None}


def needed(z, layers):
    # Close in, only India needs detail. The site's own land shapes cover the rest.
    return "india" in layers or "country" in layers or (z <= SPLIT_ZOOM and "other" in layers)


def walk(z, x, y, layers, last, visit):
    layers = clipped_layers(layers, z, x, y)
    if not needed(z, layers):
        return
    visit(z, x, y, layers)
    if z < last:
        for child in children(z, x, y):
            walk(*child, layers, last, visit)


_solid = {}


def branch(task):
    z, x, y, encoded = task
    layers = {name: shapely.from_wkb(value) for name, value in encoded.items()}
    tiles = []

    def draw(z, x, y, layers):
        key = None
        if set(layers) == {"india"} and layers["india"].equals(shapely.box(*tile_box(z, x, y, MARGIN / BASE_SIZE))):
            key = "india"
        if key not in _solid or key is None:
            data = base_tile(z, x, y, layers)
            if key:
                _solid[key] = data
        else:
            data = _solid[key]
        tiles.append((zxy_to_tileid(z, x, y), data))

    walk(z, x, y, layers, max(BASE_ZOOMS), draw)
    return tiles


def build_base(layers, workers):
    tiles, tasks = [], []

    def upper(z, x, y, found):
        if z < SPLIT_ZOOM:
            if z in BASE_ZOOMS:
                tiles.append((zxy_to_tileid(z, x, y), base_tile(z, x, y, found)))
        else:
            tasks.append((z, x, y, {name: shapely.to_wkb(value) for name, value in found.items()}))

    walk(0, 0, 0, layers, SPLIT_ZOOM, upper)
    print(f"Drawing {len(tasks)} map blocks", flush=True)
    with ProcessPoolExecutor(workers) as pool:
        for done, batch in enumerate(pool.map(branch, tasks), 1):
            tiles += batch
            if done % 50 == 0:
                print(f"{done} of {len(tasks)} blocks, {len(tiles):,} tiles", flush=True)
    return sorted(tiles)


def build_places(units, bounds):
    tiles = []
    for z in PLACE_ZOOMS:
        span = WORLD / (1 << z)
        x0, x1 = int((bounds[0] + WORLD / 2) // span), int((bounds[2] + WORLD / 2) // span)
        y0, y1 = int((WORLD / 2 - bounds[3]) // span), int((WORLD / 2 - bounds[1]) // span)
        columns, rows = x1 - x0 + 1, y1 - y0 + 1
        size = (columns * PLACE_SIZE, rows * PLACE_SIZE)
        image = Image.new("RGB", size)
        draw = ImageDraw.Draw(image)
        left, top = x0 * span - WORLD / 2, WORLD / 2 - y0 * span
        scale = PLACE_SIZE / span
        # States first, so ground with no district record keeps its state.
        # Small places last, so an enclave is not covered by its neighbour.
        for level, code, _, state, _, geometry in sorted(units, key=lambda unit: (unit[0] == "district", -unit[5].area)):
            district = code if level == "district" else 0
            colour = (state, district >> 8, district & 255)
            for part in polygons(shapely.simplify(geometry, 0.35 / scale)):
                draw.polygon([((px - left) * scale, (top - py) * scale) for px, py in part.exterior.coords], fill=colour)
        for x in range(columns):
            for y in range(rows):
                cell = image.crop((x * PLACE_SIZE, y * PLACE_SIZE, (x + 1) * PLACE_SIZE, (y + 1) * PLACE_SIZE))
                if cell.getbbox():
                    tiles.append((zxy_to_tileid(z, x0 + x, y0 + y), lossless(cell)))
    return sorted(tiles)


def save(path, tiles, zooms, bounds, name):
    west, south = unproject(*bounds[:2])
    east, north = unproject(*bounds[2:])
    with write(path) as archive:
        for tileid, data in tiles:
            archive.write_tile(tileid, data)
        archive.finalize({
            "tile_type": TileType.WEBP, "tile_compression": Compression.NONE,
            "min_lon_e7": round(west * 1e7), "min_lat_e7": round(south * 1e7),
            "max_lon_e7": round(east * 1e7), "max_lat_e7": round(north * 1e7),
            "center_lon_e7": round((west + east) * 5e6), "center_lat_e7": round((south + north) * 5e6),
            "center_zoom": min(zooms),
        }, {"name": name, "attribution": CREDIT})


def build(units_path, land_path, output, version, workers):
    start = time.monotonic()
    destination = output / version
    if destination.exists():
        raise ValueError(f"Boundary version already exists: {destination}")
    units = list(read_units(units_path))
    states = [unit for unit in units if unit[0] == "state"]
    districts = [unit for unit in units if unit[0] == "district"]
    if not states or not districts:
        raise ValueError("The units file needs states and districts")
    india = unary_union([unit[5] for unit in states])
    # Rounding leaves hairline gaps between states. Close them so they do not read as borders.
    india = shapely.MultiPolygon([shapely.Polygon(part.exterior, [hole for hole in part.interiors
                                                                 if shapely.Polygon(hole).area > 2_000_000])
                                  for part in polygons(india)])
    land = json.loads(land_path.read_text())
    other = unary_union([shapely.make_valid(shapely.transform(shape(feature["geometry"]), project))
                         for feature in land["features"]])
    # The coarser world coast does not match India's official coast. Drop the strips
    # of it that would show in the sea beside India.
    beyond = other.difference(india)
    beyond = shapely.MultiPolygon([part for part in polygons(beyond.buffer(-9_000).buffer(9_000).intersection(beyond))])
    layers = {
        "india": india, "other": beyond, "country": india.boundary,
        "states": shapely.line_merge(unary_union([unit[5].boundary for unit in states])),
        "districts": shapely.line_merge(unary_union([unit[5].boundary for unit in districts])),
    }
    print(f"Prepared {len(states)} states and {len(districts)} districts in {time.monotonic() - start:.0f} s", flush=True)
    destination.mkdir(parents=True)
    sources = {unit[4] for unit in units}
    labels = {
        "version": version, "credit": CREDIT, "source": sorted(sources),
        "states": [[code, name, *label_point(geometry)] for _, code, name, _, _, geometry in states],
        "districts": [[code, name, *label_point(geometry), state] for _, code, name, state, _, geometry in districts],
    }
    (destination / labels_name(version)).write_text(json.dumps(labels, ensure_ascii=False, separators=(",", ":")) + "\n")
    save(destination / archive_name("places", version), build_places(units, india.bounds), PLACE_ZOOMS, india.bounds,
         "State and district codes")
    save(destination / archive_name("base", version), build_base(layers, workers), BASE_ZOOMS, india.bounds, "India base map")
    for path in sorted(destination.iterdir()):
        print(f"{path.name}: {path.stat().st_size:,} bytes")
    print(f"Built {destination} in {time.monotonic() - start:.0f} s", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--units", type=Path, required=True, help="CSV export of ref_admin.units")
    parser.add_argument("--land", type=Path, required=True, help="world land GeoJSON without borders")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--workers", type=int, default=2)
    args = parser.parse_args()
    root = args.output.expanduser().resolve()
    if any((path / ".git").exists() for path in (root, *root.parents)):
        parser.error("Boundary data must live outside Git working trees")
    build(args.units, args.land, root, args.version, args.workers)


if __name__ == "__main__":
    main()
