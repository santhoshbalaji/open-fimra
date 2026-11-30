"""Encode responsive illustrations from the cached full-resolution renders."""
from pathlib import Path

from PIL import Image

SITE = Path(__file__).resolve().parents[2]
CACHE = SITE / ".art-cache/renders"
OUT = SITE / "public/media/illustration"

for prefix in ["hero", "pass-approach", "pass-scan", "pass-hotspot", "terrain-1", "terrain-2", "terrain-3"]:
    for theme in ["light", "dark"]:
        with Image.open(CACHE / f"{prefix}-{theme}.png") as image:
            widths = (480, 720, 960, 1440) if prefix == "hero" else (480, 960)
            for width in widths:
                height = round(image.height * width / image.width)
                resized = image.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
                resized.save(OUT / f"{prefix}-{theme}-{width}.webp", quality=82, method=6)
