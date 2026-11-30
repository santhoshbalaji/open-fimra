"""Build and verify versioned Open FIMRA reference data."""
import argparse
import json
import math
import os
from pathlib import Path
import platform
import re
import tempfile
import time

import numpy as np
import shapely
from osgeo import gdal, ogr, osr

from sources import fingerprint, now
from tree_cover import ACCURACY, TREE, build_tree

DEFAULT_BOUNDS = "66,5,100,39"
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")


def version_name(value):
    if not VERSION.fullmatch(value) or value == "current":
        raise ValueError("Use a version of up to 64 letters, digits, dots, underscores or hyphens")
    return value


def coverage(value):
    west, south, east, north = bounds = tuple(map(float, value.split(",")))
    if not (-180 <= west < east <= 180 and -85 <= south < north <= 85):
        raise ValueError("Expected west,south,east,north in WGS 84 within Web Mercator coverage")
    if math.ceil((east - west) * 1200) * math.ceil((north - south) * 1200) > 2_000_000_000:
        raise ValueError("Coverage exceeds the reference builder's raster size limit")
    return bounds


def output_root():
    root = Path(os.environ.get("FIMRA_REFERENCE_ROOT", "~/fimra-data/reference")).expanduser().resolve()
    if any((parent / ".git").exists() for parent in (root, *root.parents)):
        raise ValueError("Reference data must live outside Git working trees")
    return root


def resolve_version(root, version=None):
    if version is None:
        version = (root / "current").read_text().strip()
    path = root / version_name(version)
    if path.is_symlink() or not path.is_dir():
        raise ValueError(f"Missing reference build: {path}")
    return path


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def build(root, version, bounds):
    start = time.monotonic()
    root.mkdir(parents=True, exist_ok=True)
    destination = root / version
    if destination.exists() or destination.is_symlink():
        raise ValueError(f"Reference version already exists: {destination}")
    with tempfile.TemporaryDirectory(prefix=f".{version}-", dir=root) as temporary:
        stage = Path(temporary) / version
        scratch = Path(temporary) / "scratch"
        for directory in (stage / "analysis", stage / "public", scratch):
            directory.mkdir(parents=True)
        worldcover, accuracy = build_tree(bounds, stage, scratch)
        write_json(stage / ACCURACY, accuracy)

        from basemap import build_basemap
        from verification import verify

        natural_earth, etopo = build_basemap(bounds, stage, scratch)
        manifest = {
            "schema_version": 1,
            "version": version,
            "built_at": now(),
            "coverage_wgs84": bounds,
            "tools": {
                "python": platform.python_version(),
                "gdal": gdal.VersionInfo("RELEASE_NAME"),
                "proj": ".".join(map(str, [osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(),
                                          osr.GetPROJVersionMicro()])),
                "numpy": np.__version__,
                "shapely": shapely.__version__,
                "geos": shapely.geos_version_string,
                "ogr_geos": ".".join(map(str, [ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(),
                                               ogr.GetGEOSVersionMicro()])),
            },
            "sources": {"worldcover": worldcover, "natural_earth": natural_earth, "etopo": etopo},
            "files": {
                path.relative_to(stage).as_posix(): fingerprint(path)
                for path in sorted(stage.rglob("*")) if path.is_file()
            },
        }
        manifest["elapsed_seconds_before_verification"] = round(time.monotonic() - start, 2)
        write_json(stage / "manifest.json", manifest)
        verify(stage)
        stage.rename(destination)
        pointer = Path(temporary) / "current"
        pointer.write_text(version + "\n", encoding="utf-8")
        pointer.replace(root / "current")
    print(f"Built and verified {destination} in {time.monotonic() - start:.1f} seconds", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    compile_command = commands.add_parser("build")
    compile_command.add_argument("--version", required=True)
    check_command = commands.add_parser("verify")
    check_command.add_argument("--version")
    arguments = parser.parse_args()
    gdal.UseExceptions()
    ogr.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(128 * 1024**2)
    gdal.SetConfigOption("GDAL_NUM_THREADS", "1")
    gdal.SetConfigOption("PROJ_NETWORK", "OFF")
    root = output_root()
    if arguments.command == "build":
        build(root, version_name(arguments.version), coverage(os.environ.get("FIMRA_INGEST_BOUNDS") or DEFAULT_BOUNDS))
    else:
        from verification import verify

        path = resolve_version(root, arguments.version)
        verify(path)
        print(f"Verified {path}")


if __name__ == "__main__":
    main()
