"""Encode responsive illustrations from the cached full-resolution renders."""
from pathlib import Path
import sys

from PIL import Image

SITE = Path(__file__).resolve().parents[2]
CACHE = SITE / ".art-cache/renders"
OUT = SITE / "public/media/illustration"

prefixes = ["hero", "hero-compact"]
if "--hero-only" not in sys.argv:
    prefixes += ["pass-approach", "pass-scan", "pass-hotspot", "terrain-1", "terrain-2", "terrain-3"]

for prefix in prefixes:
    for theme in ["light", "dark"]:
        with Image.open(CACHE / f"{prefix}-{theme}.png") as image:
            widths = {
                "hero": (480, 720, 960, 1440),
                "hero-compact": (480, 720, 960),
                "terrain": (480, 960, 1440),
                "pass": (480, 960),
            }["hero-compact" if prefix == "hero-compact" else prefix.split("-")[0]]
            name = f"hero-{theme}-compact" if prefix == "hero-compact" else f"{prefix}-{theme}"
            for width in widths:
                height = round(image.height * width / image.width)
                resized = image.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
                quality = 76 if prefix.startswith("hero") else 83
                if prefix == "hero-compact" and width == 960:
                    quality = 71
                resized.save(OUT / f"{name}-{width}.webp", quality=quality, method=6)
