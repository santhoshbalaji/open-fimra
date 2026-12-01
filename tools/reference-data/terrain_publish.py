"""Install immutable Fire Map terrain files and switch their public pointer."""
import argparse
import json
from pathlib import Path
import re
import shutil
import tempfile

from sources import fingerprint

LAYERS = ("terrain", "tree")
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")


def archive_name(layer, version):
    return f"{layer}-{version}.pmtiles"


def publish(build, root):
    manifest = json.loads((build / "manifest.json").read_text())
    version = manifest["version"]
    if not VERSION.fullmatch(version):
        raise ValueError("Invalid terrain version")
    names = {layer: archive_name(layer, version) for layer in LAYERS}
    for name in names.values():
        source = build / name
        with source.open("rb") as archive:
            if archive.read(8) != b"PMTiles\x03":
                raise ValueError(f"Expected a PMTiles v3 archive: {source}")
        if fingerprint(source) != manifest["files"][name]:
            raise ValueError(f"Archive differs from build manifest: {source}")

    versions = root / "v"
    basemap = root / "basemap"
    versions.mkdir(parents=True, exist_ok=True)
    basemap.mkdir(parents=True, exist_ok=True)
    release = versions / f"basemap-{version}"
    if not release.exists():
        # Stage on the same filesystem. Only complete archives become visible.
        with tempfile.TemporaryDirectory(prefix=".terrain-", dir=versions) as temporary:
            stage = Path(temporary) / release.name
            stage.mkdir()
            for name in names.values():
                target = stage / name
                shutil.copyfile(build / name, target)
                if fingerprint(target) != manifest["files"][name]:
                    raise ValueError(f"Archive changed during installation: {name}")
            try:
                stage.rename(release)
            except OSError:
                if not release.is_dir():
                    raise
    for name in names.values():
        if fingerprint(release / name) != manifest["files"][name]:
            raise ValueError(f"Published terrain is immutable: {release / name}")

    paths = {layer: f"v/{release.name}/{name}" for layer, name in names.items()}
    with tempfile.TemporaryDirectory(prefix=".terrain-", dir=basemap) as temporary:
        pointer = Path(temporary) / "latest.json"
        pointer.write_text(json.dumps({"version": version, **paths}, indent=2) + "\n")
        pointer.replace(basemap / pointer.name)
    return paths


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("publish_root", type=Path)
    args = parser.parse_args()
    for path in publish(args.build, args.publish_root).values():
        print(args.publish_root / path)


if __name__ == "__main__":
    main()
