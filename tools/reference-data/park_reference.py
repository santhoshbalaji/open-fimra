"""Check saved Overpass outlines and prepare a private publisher reference."""

import argparse
import json
import os
import re
import tempfile
import time
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import shapely
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.ops import linemerge

from tree_cover_area import boundaries, csv_rows

METRIC = 7755
AREA_TOLERANCE = 0.25
STATE_SHARE = 0.85
RESTRICTED = re.compile(r"protected\s*planet|\bwdpa\b|forest survey of india|\bfsi\b", re.IGNORECASE)


def coordinates(points):
    return [(point["lon"], point["lat"]) for point in points]


def rings(lines):
    if not lines:
        return []
    merged = linemerge([LineString(line) for line in lines])
    lines = [merged] if merged.geom_type == "LineString" else list(merged.geoms)
    if any(not line.is_ring for line in lines):
        raise ValueError("open or self-crossing ring")
    return [list(line.coords) for line in lines]


def outline(element):
    tags = element.get("tags", {})
    if any(RESTRICTED.search(value) for key, value in tags.items() if key.startswith("source")):
        raise ValueError("restricted geometry source in OSM tags")
    if element["type"] == "way":
        outer, inner = rings([coordinates(element["geometry"])]), []
    else:
        if tags.get("type") not in ("boundary", "multipolygon"):
            raise ValueError("relation is not a boundary or multipolygon")
        outer_lines, inner_lines = [], []
        for member in element["members"]:
            role = member["role"]
            if member["type"] == "node" and role in ("label", "admin_centre"):
                continue
            if member["type"] != "way" or role not in ("", "outer", "inner") or not member.get("geometry"):
                raise ValueError("missing or unsupported polygon member")
            (inner_lines if role == "inner" else outer_lines).append(coordinates(member["geometry"]))
        outer, inner = rings(outer_lines), rings(inner_lines)
    shells = [Polygon(ring) for ring in outer]
    holes = [[] for _ in shells]
    for ring in inner:
        hole = Polygon(ring)
        parents = [i for i, shell in enumerate(shells) if shell.contains(hole)]
        if not parents:
            raise ValueError("inner ring outside the outline")
        holes[min(parents, key=lambda i: shells[i].area)].append(ring)
    polygons = [Polygon(shell, own) for shell, own in zip(outer, holes, strict=True)]
    result = polygons[0] if len(polygons) == 1 else MultiPolygon(polygons)
    if result.is_empty or not result.is_valid or result.area <= 0:
        raise ValueError("invalid polygon")
    return result


def admin_shapes(admin, level, codes=None):
    crosswalk = {row["source_id"]: row["lgd_code"] for row in csv_rows(admin / "crosswalk.csv")
                 if row["level"] == level}
    return {crosswalk[source]: polygon for source, _, polygon in boundaries(admin, level, METRIC)
            if source in crosswalk and (codes is None or crosswalk[source] in codes)}


def study(elements, states, districts, catalog):
    from pyproj import Transformer

    project = Transformer.from_crs(4326, METRIC, always_xy=True)
    district_ids = list(districts)
    district_tree = shapely.STRtree(list(districts.values()))
    state_tree = shapely.STRtree(list(states.values()))
    state_ids = list(states)
    parks, report = [], {}
    for row in catalog:
        if row["omission"]:
            report[row["slug"]] = row["omission"]
            continue
        try:
            obj = elements.get(row["osm"])
            if not obj:
                raise ValueError("OSM object missing from saved download")
            polygon = shapely.transform(outline(obj), project.transform, interleaved=False)
            if polygon.is_empty or not polygon.is_valid:
                raise ValueError("invalid projected polygon")
            area = polygon.area / 1e6
            expected = float(row["reference_km2"])
            if not (1 - AREA_TOLERANCE <= area / expected <= 1 + AREA_TOLERANCE):
                raise ValueError(f"outline has {area:.1f} km², reference is {expected:g} km²")
            own = row["states"].split("|")
            if any(not re.fullmatch(r"[1-9][0-9]*", code) or code not in states for code in own):
                raise ValueError("state LGD code unavailable")
            state = shapely.union_all([states[code] for code in own])
            share = polygon.intersection(state).area / polygon.area
            coastal = row["outline_kind"] in ("marine national park", "estuarine national park")
            if coastal:
                # The administrative reference represents land. Verify the coastal
                # attachment and extent for officially marine or estuarine parks.
                if not share or polygon.intersection(state.buffer(5000)).area / polygon.area < 0.95:
                    raise ValueError("marine outline does not follow the listed state's coast")
            elif share < STATE_SHARE:
                raise ValueError(f"{share:.1%} of outline inside listed state area")
            if any(polygon.intersection(states[state_ids[i]]).area > 0.05 * polygon.area
                   for i in state_tree.query(polygon, predicate="intersects") if state_ids[i] not in own):
                raise ValueError("more than 5% of outline falls in another state")
            if any(not polygon.intersection(states[code]).area for code in own):
                raise ValueError("outline misses one listed state")
            touched = sorted((district_ids[i] for i in district_tree.query(polygon, predicate="intersects")
                              if polygon.intersection(districts[district_ids[i]]).area > 0), key=int)
            parks.append({
                **{key: row[key] for key in ("slug", "name", "kind", "outline_kind")},
                "aliases": row["aliases"].split("|") if row["aliases"] else [],
                "states": own, "districts": touched, "wkb": polygon.wkb_hex,
            })
            report[row["slug"]] = {"area_km2": round(area, 2), "share_in_state": round(share, 4)}
        except (ValueError, KeyError, shapely.GEOSException) as error:
            report[row["slug"]] = str(error)
    return parks, report


def load_elements(paths):
    result = {}
    for path in paths:
        data = json.loads(path.read_bytes())
        if "remark" in data:
            raise ValueError(f"Incomplete Overpass response in {path.name}")
        result.update({f'{e["type"]}/{e["id"]}': e for e in data["elements"]})
    return result


def download(catalog, folder):
    folder.mkdir(parents=True, exist_ok=True)
    objects = sorted({row["osm"] for row in catalog if not row["omission"]})
    for start in range(0, len(objects), 25):
        batch = objects[start:start + 25]
        selectors = []
        for kind in ("way", "relation"):
            ids = [key.split("/")[1] for key in batch if key.startswith(kind + "/")]
            if ids:
                selectors.append(f'{kind}(id:{",".join(ids)});')
        query = "[out:json][timeout:75];(" + "".join(selectors) + ");out geom;"
        endpoint = "https://overpass-api.de/api/interpreter?"
        request = Request(endpoint + urlencode({"data": query}), headers={"User-Agent": "reader/1.0", "Accept": "*/*"})
        with urlopen(request, timeout=90) as response:
            body = response.read()
        data = json.loads(body)
        if "remark" in data:
            raise ValueError("Incomplete Overpass response")
        private_json(folder / f"parks-{start:04d}.json", data)
        time.sleep(3)


def private_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
        temp = Path(file.name)
        try:
            json.dump(value, file, ensure_ascii=False, separators=(",", ":"))
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    fetch = commands.add_parser("fetch")
    fetch.add_argument("output_dir", type=Path)
    build = commands.add_parser("build")
    build.add_argument("admin", type=Path)
    build.add_argument("output", type=Path)
    build.add_argument("report", type=Path)
    build.add_argument("downloads", nargs="+", type=Path)
    args = parser.parse_args()
    catalog = csv_rows(args.catalog)
    if len({row["slug"] for row in catalog}) != len(catalog) or any(
            not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", row["slug"])
            or not row["omission"] and not re.fullmatch(r"(way|relation)/[1-9][0-9]*", row["osm"]) for row in catalog):
        parser.error("Expected unique slugs and valid OSM object references for included parks")
    if args.command == "fetch":
        download(catalog, args.output_dir)
        return
    states = admin_shapes(args.admin, "state")
    districts = admin_shapes(args.admin, "district")
    parks, report = study(load_elements(args.downloads), states, districts, catalog)
    private_json(args.report, report)
    print(f"Park outlines accepted: {len(parks)} of {len(catalog)}")
    if any(isinstance(report[row["slug"]], str) for row in catalog if not row["omission"]):
        raise SystemExit("Some selected outlines failed validation. See the private report.")
    private_json(args.output, {"schema_version": 1, "parks": parks})


if __name__ == "__main__":
    main()
