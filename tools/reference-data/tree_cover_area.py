"""Tabulate WorldCover tree cover on the private LGD district grid."""

import argparse
import csv
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import rasterio
import shapefile
import shapely
from pyproj import Transformer
from rasterio.features import rasterize
from rasterio.windows import Window
from shapely.geometry import shape

GRID_CRS = 6933
CELL_METRES = 100
SHARE_SCALE = 10_000
KM2 = CELL_METRES ** 2 / 1_000_000


def csv_rows(path):
    with path.open(encoding="utf-8-sig", newline="") as file:
        return list(csv.DictReader(file))


def normalized_name(value):
    return re.sub(r"[^a-z0-9]", "", value.lower())


def boundaries(admin, level, crs):
    path = admin / f"{level.upper()}_BOUNDARY.shp"
    project = Transformer.from_crs(path.with_suffix(".prj").read_text(), crs, always_xy=True)
    def transform(coords):
        return np.column_stack(project.transform(coords[:, 0], coords[:, 1]))

    with shapefile.Reader(str(path), encoding="utf-8") as source:
        for i, record in enumerate(source.iterShapeRecords()):
            polygon = shapely.make_valid(shape(record.shape.__geo_interface__))
            # The source can contain collapsed linework alongside polygons.
            if polygon.geom_type == "GeometryCollection":
                polygon = shapely.union_all([part for part in polygon.geoms if part.area])
            yield str(i), {k.lower(): v for k, v in record.record.as_dict().items()}, shapely.transform(polygon, transform)


def collect(raster, shapes):
    geoms = [row[2] for row in shapes]
    tree = shapely.STRtree(geoms)
    land = np.zeros(len(geoms) + 1, dtype=np.int64)
    share = np.zeros_like(land)
    for y in range(0, raster.height, 256):
        height = min(256, raster.height - y)
        window = Window(0, y, raster.width, height)
        bounds = shapely.box(*raster.window_bounds(window))
        ids = sorted(tree.query(bounds, predicate="intersects"))
        if not ids:
            continue
        labels = rasterize([(geoms[i], i + 1) for i in ids], out_shape=(height, raster.width),
                           transform=raster.window_transform(window), dtype="int32")
        columns = np.flatnonzero(labels.any(axis=0))
        if not len(columns):
            continue
        west, east = int(columns[0]), int(columns[-1]) + 1
        labels = labels[:, west:east].ravel()
        values = raster.read(1, window=Window(west, y, east - west, height)).ravel()
        valid = labels != 0
        if np.any(values[valid] > SHARE_SCALE):
            raise ValueError("Tree cover is outside the expected share range")
        land += np.bincount(labels, minlength=len(land))
        share += np.bincount(labels, weights=values, minlength=len(share)).astype(np.int64)
    return list(zip(land[1:].tolist(), share[1:].tolist(), strict=True))


def tabulate(raster_path, admin, output, report):
    directory = {(r["level"], r["lgd_code"]): r for r in csv_rows(admin / "lgd.csv")}
    crosswalk = {(r["level"], r["source_id"]): r["lgd_code"] for r in csv_rows(admin / "crosswalk.csv")}
    excluded = {(r["level"], r["source_id"]): r["reason"] for r in csv_rows(admin / "excluded.csv")}
    if (set(crosswalk) & set(excluded)
            or sorted((level, code) for (level, _), code in crosswalk.items()) != sorted(directory)):
        raise ValueError("LGD crosswalk and directory disagree")
    with rasterio.open(raster_path) as raster:
        if (raster.crs.to_epsg() != GRID_CRS or raster.res != (CELL_METRES, CELL_METRES)
                or raster.descriptions[0] != "WorldCover class 10"
                or not np.isclose(raster.scales[0], 1 / SHARE_SCALE)):
            raise ValueError("Expected WorldCover class 10 as shares on the 100 m equal-area grid")
        states = list(boundaries(admin, "state", GRID_CRS))
        districts = list(boundaries(admin, "district", GRID_CRS))
        for level, rows in (("state", states), ("district", districts)):
            if {(level, source) for source, *_ in rows} != {key for key in crosswalk.keys() | excluded.keys() if key[0] == level}:
                raise ValueError(f"Incomplete {level} crosswalk")
        totals = collect(raster, districts)

    state_shapes = {crosswalk["state", source]: polygon for source, _, polygon in states
                    if ("state", source) in crosswalk}
    state_land, state_share = Counter(), Counter()
    mismatches, unmapped, csv_data = [], [], []
    for (source, fields, polygon), (land, share) in zip(districts, totals, strict=True):
        key = ("district", source)
        code = crosswalk.get(key)
        if code is None:
            unmapped.append({"source_id": source, "reason": excluded[key],
                             "land_km2": land * KM2, "tree_cover_km2": share * KM2 / SHARE_SCALE})
            continue
        item = directory["district", code]
        state = item["state_lgd_code"]
        source_name = str(fields.get("district", ""))
        prefix_differs = source_name[:3].lower() != item["name"][:3].lower()
        if prefix_differs or normalized_name(source_name) != normalized_name(item["name"]):
            match = polygon.intersection(state_shapes[state]).area / polygon.area
            mismatches.append({"lgd_code": code, "source_name": source_name, "lgd_name": item["name"],
                               "state_lgd_code": state, "share_in_state": round(match, 4), "prefix_differs": prefix_differs})
            if match < 0.85:
                raise ValueError(f"District LGD {code} overlaps less than 85% with its assigned state")
        state_land[state] += land
        state_share[state] += share
        csv_data.append(("district", code, land, share))
    if set(state_land) != set(state_shapes):
        raise ValueError("A state has no coded district")
    csv_data.extend(("state", code, state_land[code], state_share[code]) for code in state_land)
    with output.open("w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file, lineterminator="\n")
        writer.writerow(["level", "lgd_code", "land_km2", "tree_cover_km2"])
        for level, code, land, share in sorted(csv_data, key=lambda row: (row[0], int(row[1]))):
            writer.writerow([level, code, f"{land * KM2:.2f}", f"{share * KM2 / SHARE_SCALE:.6f}"])
    report.write_text(json.dumps({"different_names": mismatches, "uncoded_districts": unmapped,
                                  "uncoded_state_features": sum(level == "state" for level, _ in excluded),
                                  "land_km2": sum(state_land.values()) * KM2,
                                  "tree_cover_km2": sum(state_share.values()) * KM2 / SHARE_SCALE}, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("worldcover", type=Path)
    parser.add_argument("admin", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("private_report", type=Path)
    args = parser.parse_args()
    tabulate(args.worldcover, args.admin, args.output, args.private_report)


if __name__ == "__main__":
    main()
