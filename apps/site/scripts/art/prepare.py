"""Fetch upstream artwork inputs and extract local textures and terrain rasters."""
import json
from math import cos, radians
from pathlib import Path
from shutil import copyfileobj
from urllib.request import urlopen

import numpy as np
import rasterio
from PIL import Image
from rasterio.enums import Resampling
from rasterio.windows import bounds as window_bounds, from_bounds

SITE = Path(__file__).resolve().parents[2]
CACHE = SITE / ".art-cache"
OUT = SITE / "public/media/illustration"
SOURCE = SITE / "src/components/illustration"
NASA = "https://assets.science.nasa.gov/content/dam/science/esd/eo/images"
DEM = "Copernicus_DSM_COG_10_N22_00_E078_00_DEM"
WORLDCOVER = "ESA_WorldCover_10m_2021_v200_N21E078_Map.tif"
SOURCES = {
    "day.jpg": f"{NASA}/bmng/bmng-topography-bathymetry/april/world.topo.bathy.200404.3x5400x2700.jpg",
    "night.jpg": f"{NASA}/imagerecords/144000/144898/BlackMarble_2016_01deg.jpg",
    "dem.tif": f"https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/{DEM}/{DEM}.tif",
    "cover.tif": f"https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/{WORLDCOVER}",
}


def download(name, url):
    path = CACHE / name
    if not path.exists():
        print(f"Downloading {name}", flush=True)
        temp = path.with_suffix(".part")
        with urlopen(url, timeout=90) as response, temp.open("wb") as file:
            copyfileobj(response, file)
        temp.replace(path)
    return path


def sample(path, bounds, shape):
    with rasterio.open(path) as tile:
        window = from_bounds(*bounds, tile.transform)
        return tile.read(1, window=window, out_shape=shape, out_dtype="float32", resampling=Resampling.bilinear)


def main():
    CACHE.mkdir(exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    inputs = {name: download(name, url) for name, url in SOURCES.items()}
    for theme, name in [("light", "day.jpg"), ("dark", "night.jpg")]:
        with Image.open(inputs[name]) as image:
            rgb = image.convert("RGB")
            rgb.resize((2048, 1024), Image.Resampling.LANCZOS).save(
                OUT / f"earth-{theme}.webp", quality=84, method=6
            )
            width = min(4096, rgb.width)
            rgb.resize((width, width // 2), Image.Resampling.LANCZOS).save(
                CACHE / f"earth-hero-{theme}.webp", quality=89, method=6
            )

    # Snap the study area to native WorldCover cells. The categorical raster is
    # read directly, and the lower-resolution DEM is aligned to those cells.
    lon, lat = 78.4305, 22.479
    bounds = (lon - 0.0068, lat - 0.0063, lon + 0.0068, lat + 0.0063)
    with rasterio.open(inputs["cover.tif"]) as tile:
        window = from_bounds(*bounds, tile.transform).round_offsets().round_lengths()
        trees = tile.read(1, window=window) == 10
        west, south, east, north = window_bounds(window, tile.transform)

    width_m = (east - west) * 111_320 * cos(radians(lat))
    height_m = (north - south) * 110_730
    rows, cols = trees.shape
    dy, dx = height_m / rows, width_m / cols
    elevation = sample(inputs["dem.tif"], (west, south, east, north), trees.shape)
    slope_y, slope_x = np.gradient(elevation, dy, dx)
    normal_length = np.sqrt(1 + slope_x**2 + slope_y**2)

    def illumination(azimuth, altitude):
        azimuth, altitude = radians(azimuth), radians(altitude)
        sun_x = np.sin(azimuth) * np.cos(altitude)
        sun_y = -np.cos(azimuth) * np.cos(altitude)
        return np.maximum(0, (np.sin(altitude) - slope_x * sun_x - slope_y * sun_y) / normal_length)

    hillshade = 0.75 * illumination(315, 35) + 0.25 * illumination(40, 55)
    height = np.rint((elevation - elevation.min()) / np.ptp(elevation) * 65535).astype(np.uint16)
    raster = np.stack([height >> 8, height & 255, np.rint(hillshade * 255)], axis=-1).astype(np.uint8)
    Image.fromarray(raster).save(CACHE / "satpura-dem.png")
    Image.fromarray(trees.astype(np.uint8) * 255).save(CACHE / "satpura-trees.png")

    # Area-weight cells cut by the 375 m footprint instead of counting their
    # centres. The outline and all three terrain renders use the same bounds.
    centre_x = (lon - west) / (east - west)
    centre_y = (north - lat) / (north - south)
    if not trees[int(centre_y * rows), int(centre_x * cols)]:
        raise ValueError("The example detection centre must fall on a tree-cover cell")
    half_x, half_y = 187.5 / width_m, 187.5 / height_m
    left, top = centre_x - half_x, centre_y - half_y
    right, bottom = centre_x + half_x, centre_y + half_y

    def overlap(size, start, end):
        edge = np.arange(size)
        return np.maximum(0, np.minimum(edge + 1, end * size) - np.maximum(edge, start * size))

    weights = np.outer(overlap(rows, top, bottom), overlap(cols, left, right))
    metadata = {
        "footprint": [round(value, 7) for value in (left, top, right, bottom)],
        "widthMetres": round(width_m, 2),
        "heightMetres": round(height_m, 2),
        "reliefMetres": round(float(np.ptp(elevation)), 2),
        "treeShare": round(float(np.sum(trees * weights) / np.sum(weights) * 100), 1),
    }
    (SOURCE / "satpura.json").write_text(json.dumps(metadata, indent=2) + "\n")


if __name__ == "__main__":
    main()
