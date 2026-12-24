"""Build the list of public hospitals that fire pages use, and publish it.

The input is the health facility register of the Ministry of Health and Family Welfare.
Many of its positions are wrong, so a hospital stays only when its position fits its state and district.
"""
import argparse
from collections import Counter, defaultdict
import csv
from difflib import SequenceMatcher
import json
from math import cos, floor, hypot, radians
from pathlib import Path
import re
import shutil
import sys
import tempfile

from shapely import STRtree, from_wkb
from shapely.geometry import Point

from boundaries_publish import VERSION

# Largest first. The first of two records at one place stays.
KINDS = {
    "District Hospital": "District hospital",
    "Medical Colleges Hospital": "Medical college hospital",
    "Sub-District Hospital": "Sub-district hospital",
    "Civil Hospital/General Hospital": "General hospital",
    "Referral Hospital": "Referral hospital",
    "Community Health Center": "Community health centre",
}
NAMES = list(dict.fromkeys(KINDS.values()))
CREDIT = "National Identification Number (NIN) health facility register, Ministry of Health and Family Welfare, through data.gov.in"
LICENCE = "https://www.data.gov.in/Godl"
TILE = 4
NEAR_DISTRICT = .1  # degrees, about 11 km
SAME_PLACE_KM = .5
# With fewer hospitals than this for each district, the nearest one listed is often not the nearest one.
LEAST_PER_DISTRICT = 2

SPECIAL = re.compile(r"notional|\b(eye|netra|cancer|oncology|mental|psychiatr\w*|dental|tb|t\.b|chest|leprosy|maternity|matern\w*|"
                     r"wom[ae]n'?s?|mahila|zanana|lady|child\w*|p(ae|e)diatric|infectious|isolation|ayu\w*|homoeo\w*|unani|"
                     r"nursing home|family welfare|fw|ppc|p\.p\.c)\b", re.I)
KIND_WORDS = re.compile(
    r"\([^)]*\)|(?-i:(?<=[a-z])CHC\b)|\b(u?chc|c\.h\.c|r\.? ?h|s\.?d\.?h|d\.?h|t\.?h|c\.?h|g\.?h|m\.?c\.?h|bphc|fru|h\.q|hq|hqh|"
    r"(govt\.?|government)? ?((community|comunity) health cent(re|er)|(sub[- ]?(district|divisional|division|div|dist)|"
    r"district|dist|taluka?|civil|general|referral|rural|area)\.? (hospital|hosp)))\b\.?", re.I)


def plain(name):
    words = re.sub(r"\b(district|dist|the|and)\b", " ", re.sub(r"[^a-z ]", " ", (name or "").lower()))
    return " ".join(words.split())


def alike(first, second):
    """Say whether two spellings can be the same place. Registers and boundaries use different ones."""
    first, second = plain(first), plain(second)
    if not first or not second:
        return False
    if min(len(first), len(second)) > 4 and (first in second or second in first):
        return True
    return SequenceMatcher(None, first.replace(" ", ""), second.replace(" ", "")).ratio() > .8


def shown_name(name, place, district):
    """Remove the words that the kind already says, and give the name one style of capitals."""
    short = " ".join(KIND_WORDS.sub(" ", name).split()).strip(" ,.-*/&")
    if len(plain(short)) < 3:
        short = next((other.strip(" *") for other in (place, district) if len(plain(other)) > 2), name)
    if short.isupper() or short.islower():
        short = re.sub(r"[^\W\d_]+", lambda word: word[0].capitalize(), short)
    return short[:70]


def rounded(value):
    return abs(value * 100 - round(value * 100)) < 1e-5 or abs(value - round(value)) < .002


def km(first, second):
    return hypot((first[0] - second[0]) * cos(radians(first[1])), first[1] - second[1]) * 111.2


def read_units(path):
    csv.field_size_limit(sys.maxsize)
    with path.open(newline="") as file:
        rows = csv.reader(file)
        next(rows)
        return [{"level": level, "lgd_code": code, "name": name, "state": state, "shape": from_wkb(geometry)}
                for level, code, name, state, _, geometry in rows]


def check(facilities, units):
    """Keep each hospital whose position fits its record, and count why the others go."""
    states = {unit["lgd_code"]: unit for unit in units if unit["level"] == "state"}
    districts = [unit for unit in units if unit["level"] == "district"]
    names = defaultdict(list)
    for unit in districts:
        names[unit["state"]].append(unit["name"])
    state_list = list(states.values())
    state_tree, district_tree = (STRtree([unit["shape"] for unit in group]) for group in (state_list, districts))
    points = Counter((row["lon"], row["lat"]) for row in facilities)
    counts, kept = Counter(), []
    for row in facilities:
        at = Point(row["lon"], row["lat"])
        inside = [state_list[i] for i in state_tree.query(at, "intersects")]
        near = [districts[i] for i in district_tree.query(at, "dwithin", NEAR_DISTRICT)]
        if SPECIAL.search(row["name"]):
            reason = "special or not a hospital"
        elif rounded(row["lon"]) and rounded(row["lat"]):
            reason = "rounded position"
        elif points[row["lon"], row["lat"]] > 2:
            reason = "position shared by many"
        elif not inside or not any(alike(row["state"], unit["name"]) for unit in inside):
            reason = "outside its state"
        elif (any(alike(row["district"], name) for name in names[inside[0]["lgd_code"]])
              and not any(alike(row["district"], unit["name"]) for unit in near)):
            reason = "outside its district"
        else:
            reason = "kept"
            kept.append({**row, "state_code": inside[0]["lgd_code"],
                         "shown": shown_name(row["name"], row["place"], row["district"])})
        counts[reason] += 1
    enough = {code for code in states if names[code]
              and sum(row["state_code"] == code for row in kept) >= LEAST_PER_DISTRICT * len(names[code])}
    return one_per_place(kept), sorted(enough, key=int), counts


def one_per_place(rows):
    cells, result = defaultdict(list), []
    for row in sorted(rows, key=lambda row: (NAMES.index(row["kind"]), row["shown"])):
        at = row["lon"], row["lat"]
        x, y = floor(at[0] * 50), floor(at[1] * 50)
        if any(km(at, other) < SAME_PLACE_KM for i in (-1, 0, 1) for j in (-1, 0, 1) for other in cells[x + i, y + j]):
            continue
        cells[x, y].append(at)
        result.append(row)
    return result


def build(rows, states, updated, output):
    if not VERSION.fullmatch(output.name):
        raise ValueError("Invalid hospital list version")
    output.mkdir(parents=True)
    tiles = defaultdict(list)
    for row in rows:
        key = "-".join(str(floor(row[axis] / TILE) * TILE) for axis in ("lat", "lon"))
        tiles[key].append([row["shown"], NAMES.index(row["kind"]), round(row["lon"], 4), round(row["lat"], 4)])
    for key, hospitals in tiles.items():
        (output / f"{key}.json").write_text(json.dumps(
            {"schema_version": 1, "hospitals": sorted(hospitals)}, ensure_ascii=False, separators=(",", ":")))
    (output / "index.json").write_text(json.dumps({
        "schema_version": 1, "version": output.name, "updated": updated, "credit": CREDIT, "licence": LICENCE,
        "kinds": NAMES, "tile_degrees": TILE, "states": states, "count": len(rows), "tiles": sorted(tiles)}, indent=2) + "\n")


def publish(build, root):
    """Copy one build under its version, then switch the pointer."""
    index = json.loads((build / "index.json").read_text())
    if index["version"] != build.name or not VERSION.fullmatch(build.name):
        raise ValueError("Invalid hospital list version")
    versions, folder = root / "v", root / "hospitals"
    for path in (versions, folder):
        path.mkdir(parents=True, exist_ok=True)
    release = versions / f"hospitals-{build.name}"
    names = [f"{key}.json" for key in index["tiles"]]
    if not release.exists():
        with tempfile.TemporaryDirectory(prefix=".hospitals-", dir=versions) as temporary:
            stage = Path(temporary) / release.name
            stage.mkdir()
            for name in names:
                shutil.copyfile(build / name, stage / name)
            stage.rename(release)
    for name in names:
        if (release / name).read_bytes() != (build / name).read_bytes():
            raise ValueError(f"Published hospital lists are immutable: {release / name}")
    pointer = {**index, "tiles": {key: f"v/{release.name}/{key}.json" for key in index["tiles"]}}
    with tempfile.TemporaryDirectory(prefix=".hospitals-", dir=folder) as temporary:
        path = Path(temporary) / "latest.json"
        path.write_text(json.dumps(pointer, indent=2) + "\n")
        path.replace(folder / path.name)
    return pointer


def read_facilities(path):
    import pyarrow.parquet as parquet

    columns = {"health_facility_name": "name", "facility_type": "kind", "taluka_name": "place", "district_name": "district",
               "state_name": "state", "xmin": "lon", "ymin": "lat"}
    rows = parquet.read_table(path, columns=list(columns)).rename_columns(list(columns.values())).to_pylist()
    return [{**row, "name": " ".join((row["name"] or "").split()), "kind": KINDS[row["kind"]], "place": row["place"] or "",
             "district": row["district"] or ""}
            for row in rows if row["kind"] in KINDS and row["lon"] and row["lat"]]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    make = commands.add_parser("build")
    make.add_argument("--facilities", type=Path, required=True, help="Parquet file of the register")
    make.add_argument("--units", type=Path, required=True, help="The units export that boundaries.py reads")
    make.add_argument("--updated", required=True, help="Year of the register")
    make.add_argument("--output", type=Path, required=True, help="New folder, named after the version")
    install = commands.add_parser("publish")
    install.add_argument("build", type=Path)
    install.add_argument("publish_root", type=Path)
    args = parser.parse_args()
    if args.command == "publish":
        print(json.dumps(publish(args.build, args.publish_root), indent=2))
        return
    rows, states, counts = check(read_facilities(args.facilities), read_units(args.units))
    build(rows, states, args.updated, args.output)
    print(json.dumps({"listed": len(rows), "states": states, "checks": counts}, indent=2))


if __name__ == "__main__":
    main()
