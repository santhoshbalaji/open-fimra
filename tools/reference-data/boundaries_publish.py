"""Install immutable boundary picture tiles and switch their public pointer."""
import argparse
import json
from pathlib import Path
import re
import shutil
import tempfile

ARCHIVES = ("base", "places", "canopy")
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")


def archive_name(layer, version):
    return f"{layer}-{version}.pmtiles"


def labels_name(version):
    return f"labels-{version}.json"


def publish(build, root):
    version = build.name
    if not VERSION.fullmatch(version):
        raise ValueError("Invalid boundary version")
    names = {**{layer: archive_name(layer, version) for layer in ARCHIVES}, "labels": labels_name(version)}
    for layer in ARCHIVES:
        with (build / names[layer]).open("rb") as archive:
            if archive.read(8) != b"PMTiles\x03":
                raise ValueError(f"Expected a PMTiles v3 archive: {names[layer]}")
    labels = json.loads((build / names["labels"]).read_text())

    versions, basemap = root / "v", root / "basemap/india"
    for folder in (versions, basemap):
        folder.mkdir(parents=True, exist_ok=True)
    release = versions / f"basemap-{version}"
    if not release.exists():
        # Stage on the same filesystem. Only complete archives become visible.
        with tempfile.TemporaryDirectory(prefix=".boundaries-", dir=versions) as temporary:
            stage = Path(temporary) / release.name
            stage.mkdir()
            for name in names.values():
                shutil.copyfile(build / name, stage / name)
            stage.rename(release)
    for name in names.values():
        if (release / name).stat().st_size != (build / name).stat().st_size:
            raise ValueError(f"Published boundary tiles are immutable: {release / name}")

    pointer = {"version": version, "credit": labels["credit"],
               **{layer: f"v/{release.name}/{name}" for layer, name in names.items()}}
    with tempfile.TemporaryDirectory(prefix=".boundaries-", dir=basemap) as temporary:
        path = Path(temporary) / "latest.json"
        path.write_text(json.dumps(pointer, indent=2) + "\n")
        path.replace(basemap / path.name)
    return pointer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("publish_root", type=Path)
    args = parser.parse_args()
    print(json.dumps(publish(args.build, args.publish_root), indent=2))


if __name__ == "__main__":
    main()
