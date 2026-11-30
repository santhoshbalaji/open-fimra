"""Fetch upstream artwork inputs and extract local textures and terrain rasters."""
import json
from pathlib import Path
from shutil import copyfileobj
from urllib.request import urlopen

import numpy as np
import rasterio
from PIL import Image
from rasterio.enums import Resampling
from rasterio.windows import from_bounds

SITE = Path(__file__).resolve().parents[2]
CACHE = SITE / ".art-cache"
OUT = SITE / "public/media/illustration"
NASA = "https://assets.science.nasa.gov/content/dam/science/esd/eo/images"
DEM = "Copernicus_DSM_COG_10_N22_00_E078_00_DEM"
WORLDCOVER = "ESA_WorldCover_10m_2021_v200_N21E078_Map.tif"
SOURCES = {
    "day.jpg": f"{NASA}/bmng/bmng-topography-bathymetry/april/world.topo.bathy.200404.3x5400x2700.jpg",
    "night.jpg": f"{NASA}/imagerecords/144000/144898/BlackMarble_2016_01deg.jpg",
    "dem.tif": f"https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/{DEM}/{DEM}.tif",
    "cover.tif": f"https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/{WORLDCOVER}",
    "coastlines.geojson": "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_110m_coastline.geojson",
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


def sample(path, bounds, resampling):
    with rasterio.open(path) as tile:
        window = from_bounds(*bounds, tile.transform)
        return tile.read(1, window=window, out_shape=(256, 256), resampling=resampling)


def main():
    CACHE.mkdir(exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    inputs = {name: download(name, url) for name, url in SOURCES.items()}
    for theme, name in [("light", "day.jpg"), ("dark", "night.jpg")]:
        with Image.open(inputs[name]) as image:
            image.convert("RGB").resize((2048, 1024), Image.Resampling.LANCZOS).save(
                OUT / f"earth-{theme}.webp", quality=83, method=6
            )

    # A roughly 1.4 km square centred on the Pachmarhi plateau in the Satpura Range.
    # A 375 m footprint covers 27% of the width of the rendered block.
    lon, lat = 78.423, 22.465
    bounds = (lon - 0.0068, lat - 0.0063, lon + 0.0068, lat + 0.0063)
    elevation = sample(inputs["dem.tif"], bounds, Resampling.bilinear)
    trees = sample(inputs["cover.tif"], bounds, Resampling.nearest) == 10
    height = (elevation - elevation.min()) / np.ptp(elevation)
    Image.fromarray(np.rint(height * 255).astype(np.uint8)).save(CACHE / "satpura-dem.png")
    Image.fromarray(trees.astype(np.uint8) * 255).save(CACHE / "satpura-trees.png")
    coastlines = json.loads(inputs["coastlines.geojson"].read_text())
    lines = [feature["geometry"]["coordinates"] for feature in coastlines["features"]]
    (CACHE / "coastlines.json").write_text(json.dumps(lines, separators=(",", ":")))


if __name__ == "__main__":
    main()
