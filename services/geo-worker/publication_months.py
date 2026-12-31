"""Prepare the map, counts and large fires of each calendar month in India once.

The live update only points to these files. refresh() builds them after it, one
month at a time, so a busy month never delays the newest hotspots. A month is
built again only when its days, its large fires or the places change.
"""

import csv
import io
import json
import math
import os
import shutil
import sqlite3
import tempfile
import time
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from PIL import Image

from publication_area_cache import ARCHIVE_START, DAY, INDIA, IST, partial_day
from publication_files import digest, read_json, sync, write_json
from publication_objects import ObjectStore
from publication_rows import compact, utc_text

SCHEMA = 1
INDEX = "months/index.json"
FOLDER = "map-months"
CURRENT = "current.json"
# The months with the public rule for large fires. The others stay, so the rule can go off again at once.
CURRENT_LARGE = "current-large-rule.json"
# One pixel of the dot picture is one pixel of a map tile at this zoom, about 2.4 km.
DOT_ZOOM = 5
WORLD = 512 * 2 ** DOT_ZOOM
FRAME = (67.0, 6.0, 98.5, 38.0)
# Points are stored for each square degree, as steps of about 10 metres.
STEPS = 10_000
TOP_DISTRICTS = 10
# India lists this many of its biggest fires. A state lists them all.
BIGGEST = 1000
# A running month, and an old month that gets late data for days, changes with each update.
MAP_AGAIN = timedelta(hours=1)
DOWNLOADS_AGAIN = timedelta(hours=6)
MINUTE_US = 60_000_000


def json_bytes(value):
    return (compact(value) + "\n").encode()


def bounds(month):
    """The first day of a month and of the next one."""
    first = date.fromisoformat(f"{month}-01")
    return first, (first + 32 * DAY).replace(day=1)


def instants(month):
    return [datetime.combine(day, datetime.min.time(), IST).astimezone(UTC) for day in bounds(month)]


def utc_days(month):
    """A month in India starts at 18:30 UTC of the day before."""
    first, end = bounds(month)
    return [first + offset * DAY for offset in range(-1, (end - first).days)]


def months_between(first, last):
    month = first.replace(day=1)
    while month <= last:
        yield month.isoformat()[:7]
        month = (month + 32 * DAY).replace(day=1)


def across(longitude):
    return (longitude + 180) / 360 * WORLD


def down(latitude):
    return (1 - np.arcsinh(np.tan(np.radians(latitude))) / math.pi) / 2 * WORLD


def dot_frame():
    west, south, east, north = FRAME
    left, top = math.floor(across(west)), math.floor(down(north))
    return {"zoom": DOT_ZOOM, "left": left, "top": top,
            "width": math.ceil(across(east)) - left, "height": math.ceil(down(south)) - top}


def dot_picture(longitude, latitude):
    """One white pixel for each place with heat. The site draws a small dot there in its own colours."""
    frame = dot_frame()
    x = np.floor(across(longitude)).astype(int) - frame["left"]
    y = np.floor(down(latitude)).astype(int) - frame["top"]
    inside = (x >= 0) & (y >= 0) & (x < frame["width"]) & (y < frame["height"])
    pixels = np.zeros((frame["height"], frame["width"]), dtype=bool)
    pixels[y[inside], x[inside]] = True
    file = io.BytesIO()
    Image.fromarray(pixels).save(file, "PNG", optimize=True)
    return file.getvalue(), int(pixels.sum())


def read_points(paths, start, end):
    columns = ["observed_at", "longitude", "latitude", "satellite"]
    tables = [pq.read_table(path / "points.geoparquet", columns=columns, use_threads=False) for path in paths]
    points = pa.concat_tables([table.replace_schema_metadata(None) for table in tables])
    kind = points.schema.field("observed_at").type
    seen = points["observed_at"]
    return points.filter(pc.and_(pc.greater_equal(seen, pa.scalar(start, kind)), pc.less(seen, pa.scalar(end, kind))))


def point_boxes(points, start):
    """Split the points into square degrees, so a close view reads only what it shows."""
    longitude, latitude = points["longitude"].to_numpy(), points["latitude"].to_numpy()
    first = int((start - datetime(1970, 1, 1, tzinfo=UTC)) / timedelta(microseconds=1))
    minutes = (points["observed_at"].cast(pa.int64()).to_numpy() - first) // MINUTE_US
    satellites = points["satellite"].to_numpy(zero_copy_only=False)
    west, south = np.floor(longitude).astype(int), np.floor(latitude).astype(int)
    order = np.lexsort((longitude, minutes, south, west))
    if not len(order):
        return
    keys = np.stack([west[order], south[order]], axis=1)
    starts = np.flatnonzero(np.any(np.diff(keys, axis=0), axis=1)) + 1
    for part in np.split(order, starts):
        x, y = int(west[part[0]]), int(south[part[0]])
        names = sorted({name or "" for name in satellites[part]})
        yield f"{x}_{y}", {
            "west": x, "south": y, "steps": STEPS,
            "x": np.rint((longitude[part] - x) * STEPS).astype(int).tolist(),
            "y": np.rint((latitude[part] - y) * STEPS).astype(int).tolist(),
            # Minutes from the start of the month, each as the step from the one before.
            "minutes": np.diff(minutes[part], prepend=0).tolist(),
            "satellites": names,
            "satellite": [names.index(name or "") for name in satellites[part]],
        }


def month_counts(cache, month, as_of):
    """Hotspots on the map and on other land, for each area and day in India."""
    first, end = bounds(month)
    today = as_of.astimezone(IST).date()
    counts = defaultdict(dict)
    for day, area, all_land, eligible in cache.execute("""
        SELECT local_day, area, sum(all_land), sum(eligible) FROM daily
        WHERE local_day >= ? AND local_day < ? GROUP BY local_day, area
    """, (first.isoformat(), min(end, today).isoformat())):
        counts[area][day] = (eligible, all_land - eligible)
    if first <= today < end:
        for day, area, _, _, all_land, eligible, *_ in partial_day(cache, as_of):
            tree, other = counts[area].get(day, (0, 0))
            counts[area][day] = (tree + eligible, other + all_land - eligible)
    return counts


def large_fires(root, catalogue):
    """Large fires by the month in India in which a satellite last saw them."""
    found = defaultdict(list)
    if not catalogue:
        return found
    for event, entry in read_json(root / "v" / catalogue / "events/.refs.json")["current"].items():
        row = entry[7] if len(entry) > 7 else None
        if row and row["tier"] == "large":
            seen = datetime.fromisoformat(row["last_seen"]).astimezone(IST)
            found[seen.date().isoformat()[:7]].append((event, entry[1], entry[2], row))
    return found


def fires_key(fires):
    return digest(sorted([event, location, row["first_seen"], row["last_seen"], row["viirs_count"],
                          row["state_name"], row["district_name"]] for event, _, location, row in fires))


def fire_rows(root, fires):
    """The newest first. The page of each fire has the codes of its places."""
    rows = []
    for event, key, location, row in fires:
        core = read_json(root / "v" / key / "events" / event / "summary.json")
        state, district = (str(code) if (code := core.get(name)) is not None else None
                           for name in ("state_lgd_code", "district_lgd_code"))
        rows.append([event, state, district, row["first_seen"], row["last_seen"], row["viirs_count"], *location])
    return sorted(rows, key=lambda row: (-datetime.fromisoformat(row[4]).timestamp(), row[0]))


FIRE_COLUMNS = ["id", "state", "district", "first_seen", "last_seen", "hotspots", "longitude", "latitude"]
# By the public rule, each fire also has the most hotspots that one pass saw in it.
RULE_COLUMNS = [*FIRE_COLUMNS, "most_in_one_pass"]


def counts_table(places, counts, days):
    """The counts of a month as a table for a spreadsheet. It has no positions."""
    file = io.StringIO()
    table = csv.writer(file, lineterminator="\n")
    table.writerow(["day_in_india", "state_lgd_code", "state", "district_lgd_code", "district",
                    "hotspots_in_forest_or_tree_cover", "hotspots_on_other_land"])
    children = defaultdict(list)
    for area, place in places.items():
        if area.startswith("district/"):
            children[f'state/{place["state_lgd_code"]}'].append(area)
    states = [area for area in places if area.startswith("state/")]
    for day in days:
        def rest(area, parts):
            whole = counts.get(area, {}).get(day, (0, 0))
            return tuple(value - sum(counts.get(part, {}).get(day, (0, 0))[i] for part in parts)
                         for i, value in enumerate(whole))

        for state in states:
            names = [day, places[state]["lgd_code"], places[state]["name"]]
            for district in children[state]:
                if any(values := counts.get(district, {}).get(day, (0, 0))):
                    table.writerow([*names, places[district]["lgd_code"], places[district]["name"], *values])
            if any(values := rest(state, children[state])):
                table.writerow([*names, "", "", *values])
        if any(values := rest(INDIA, states)):
            table.writerow([day, "", "", "", "", *values])
    return file.getvalue().encode()


def build_month(store, month, paths, cache, places, rows, as_of, by_rule=False):
    first, end = bounds(month)
    start, stop = instants(month)
    start = max(start, ARCHIVE_START)
    running = as_of < stop
    today = as_of.astimezone(IST).date()
    days = [(first + offset * DAY).isoformat() for offset in range((min(end, today + DAY) - first).days)]
    points = read_points(paths, start, as_of + timedelta(microseconds=1) if running else stop)
    counts = month_counts(cache, month, as_of)

    def series(area):
        """Hotspots on the map for each day. Other land has only a total."""
        rows = counts.get(area, {})
        return [rows.get(day, (0, 0))[0] for day in days]

    def totals(area):
        return [sum(row[i] for row in counts.get(area, {}).values()) for i in (0, 1)]

    if totals(INDIA)[0] != len(points):
        raise ValueError(f"The counts and points of {month} do not agree")
    large = defaultdict(int)
    for _, state, district, *_ in rows:
        large[INDIA] += 1
        large[f"state/{state}" if state and f"state/{state}" in places else "state/"] += 1
        if district:
            large[f"district/{district}"] += 1
    objects = []
    columns = RULE_COLUMNS if by_rule else FIRE_COLUMNS

    def put(name, value):
        payload = value if isinstance(value, bytes) else json_bytes(value)
        info = store.bytes(name, payload)
        objects.append(info["path"])
        return info

    picture, dots = dot_picture(points["longitude"].to_numpy(), points["latitude"].to_numpy())
    boxes = {name: put("points.json", box)["path"] for name, box in point_boxes(points, start)}
    head = {"schema_version": SCHEMA, "month": month, "until": utc_text(as_of) if running else None}
    children = defaultdict(list)
    for area, place in places.items():
        if area.startswith("district/"):
            children[place["state_lgd_code"]].append(area)
    states = [area for area in places if area.startswith("state/")]
    files = {}
    for area in states:
        code = places[area]["lgd_code"]
        own = [row for row in rows if row[1] == code]
        if not own and not any(totals(area)):
            continue
        files[code] = put("state.json", {
            **head, "state": code, "days": series(area),
            "district_columns": ["district", "hotspots", "other_land", "large_fires", "days"],
            "districts": [[places[district]["lgd_code"], *totals(district), large[district], series(district)]
                          for district in children[code] if large[district] or any(totals(district))],
            "fire_columns": columns, "fires": own,
        })["path"]
    unnamed = [row for row in rows if not row[1] or f"state/{row[1]}" not in places]
    if unnamed:
        files["none"] = put("state.json", {**head, "state": None, "fire_columns": columns, "fires": unnamed})["path"]
    ranked = sorted((-totals(area)[0], area) for area in places if area.startswith("district/") and totals(area)[0])
    known = [sum(values) for values in zip(*(totals(area) for area in states), strict=True)] if states else [0, 0]
    table = put(f"hotspot-counts-{month}.csv", counts_table(places, counts, days))
    india = totals(INDIA)
    by_day = defaultdict(int)
    for row in rows:
        by_day[datetime.fromisoformat(row[4]).astimezone(IST).date().isoformat()] += 1
    summary = put("month.json", {
        **head, "first_day": days[0], "last_day": days[-1], "starts_at": utc_text(start),
        "hotspots": india[0], "other_land": india[1], "large_fires": len(rows), "days": series(INDIA),
        "large_days": [by_day[day] for day in days],
        "states": [[places[area]["lgd_code"], *totals(area), large[area]] for area in states],
        "no_state": [*(whole - part for whole, part in zip(india, known, strict=True)), large["state/"]],
        "top_districts": [[places[area], -count, large[area]] for count, area in ranked[:TOP_DISTRICTS]],
        "dots": {**dot_frame(), "count": dots, "file": put("dots.png", picture)["path"]},
        "boxes": put("boxes.json", boxes)["path"], "state_files": files,
        "counts_file": {"path": table["path"], "bytes": table["bytes"]},
        # A busy month has over 10,000 large fires, which is too much for a phone.
        **({"biggest": put("biggest.json", {**head, "fire_columns": columns, "fires": rows[:BIGGEST]})["path"]} if by_rule else {}),
    })
    return {
        "row": {"month": month, "file": summary["path"], "hotspots": india[0], "other_land": india[1],
                "large_fires": len(rows), "until": head["until"]},
        "objects": sorted({*objects}),
    }


@dataclass
class Months:
    """What the last update knew, for the work that follows it."""
    root: Path
    as_of: datetime | None = None
    cache: Path | None = None
    places: dict = field(default_factory=dict)
    catalogue: str | None = None
    keys: dict = field(default_factory=dict)
    paths: dict = field(default_factory=dict)
    downloads: list = field(default_factory=list)
    large_fires: object = None
    moved: dict = field(default_factory=dict)
    # The months that the public sees follow the public rule for large fires.
    by_rule: bool = False

    @property
    def folder(self):
        return self.root / ".publisher" / FOLDER

    def current(self, by_rule=None):
        """The newest finished files of each month."""
        path = self.folder / (CURRENT_LARGE if (self.by_rule if by_rule is None else by_rule) else CURRENT)
        return read_json(path) if path.is_file() else {}

    def record(self, name):
        return read_json(self.folder / f"{name}.json")

    @staticmethod
    def expected(inputs, days, as_of):
        """The months with data, from the start of the archive to this one."""
        held = [day for day in inputs if day.isoformat() in days]
        if not held:
            return []
        first = max(min(held), ARCHIVE_START.astimezone(IST).date())
        return list(months_between(first, as_of.astimezone(IST).date()))

    def complete(self, inputs, days, as_of, fires):
        """Report whether each month is there by the public rule, with the large fires of now.

        The running month and the one before it change all the time, so they only have to be there."""
        months, current = self.expected(inputs, days, as_of), self.current(by_rule=True)
        return (all(month in current for month in months)
                and all(self.record(current[month])["fires"] == digest(fires[month]) for month in months[:-2]))

    def plan(self, inputs, days, places, catalogue, cache, as_of, downloads, *, large_fires=None, moved=None, by_rule=False):
        self.large_fires, self.moved, self.by_rule = large_fires, moved or {}, by_rule
        self.places, self.catalogue, self.cache, self.as_of, self.downloads = places, catalogue, cache, as_of, downloads
        self.keys, self.paths = {}, {}
        policy = digest([SCHEMA, places])
        for month in self.expected(inputs, days, as_of):
            own = [day for day in utc_days(month) if day.isoformat() in days]
            self.keys[month] = digest([policy, [inputs[day] for day in own]])
            self.paths[month] = [days[day.isoformat()] for day in own]

    def index(self, download_days):
        """The list of months for the site. A month without files is not in it yet."""
        return {
            "schema_version": SCHEMA, "timezone": IST.key, "rights": "rights.json",
            "months": [self.record(name)["row"] for _, name in sorted(self.current().items())],
            # The last full UTC day in a monthly download that still grows.
            "download_days": download_days,
        }

    def viewer_inputs(self):
        """Optional park counts can use the same revision of the day files."""
        rows = []
        for _, name in sorted(self.current().items()):
            record = self.record(name)
            rows.append({**record["row"], "revision": record["key"], "activity_days": record.get("activity_days")})
        return rows

    def waiting(self, now):
        """The months to build, with the missing ones and the newest first."""
        work = self.waiting_by(self.by_rule, now)
        if self.large_fires and not self.by_rule and self.large_fires.ready():
            # Prepare the months for the public rule beside the ones that the public sees.
            work += self.waiting_by(True, now)
        return work

    def waiting_by(self, by_rule, now):
        fires = self.large_fires.months(IST, self.moved) if by_rule else large_fires(self.root, self.catalogue)
        current = self.current(by_rule)
        work = []
        for month, key in self.keys.items():
            key = digest([key, "by rule", digest(fires[month])] if by_rule else [key, fires_key(fires[month])])
            record = self.record(current[month]) if month in current else None
            if record and (record["key"] == key or now - datetime.fromisoformat(record["built_at"]) < MAP_AGAIN):
                continue
            work.append((record is not None, month, key, fires[month], by_rule))
        work.sort(key=lambda item: item[1], reverse=True)
        return sorted(work, key=lambda item: item[0])

    def build(self, month, key, fires, by_rule, now):
        work = self.root / ".publisher"
        self.folder.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="stage-months-", dir=work) as stage, \
                closing(sqlite3.connect(self.cache)) as cache:
            store = ObjectStore(self.root, Path(stage))
            made = build_month(store, month, self.paths[month], cache, self.places,
                               fires if by_rule else fire_rows(self.root, fires), self.as_of, by_rule)
            store.commit()
        record = {
            **made, "key": key, "built_at": utc_text(now),
            "activity_days": [str(path.relative_to(self.root)) for path in self.paths[month]],
            **({"fires": digest(fires)} if by_rule else {}),
        }
        name = f"{month}-{digest(record)[:20]}"
        self.save(f"{name}.json", record)
        self.save(CURRENT_LARGE if by_rule else CURRENT, {**self.current(by_rule), month: name})

    def save(self, name, value):
        temporary = self.folder / f".{name}.tmp"
        write_json(temporary, value)
        sync(temporary)
        os.replace(temporary, self.folder / name)
        sync(self.folder)

    def refresh(self, seconds):
        """Build what is waiting until the time is over. The next update shows the result."""
        started, built, left, failed = time.monotonic(), [], 0, []
        now = datetime.now(UTC)
        jobs = [(month, lambda item=(month, key, fires, by_rule): self.build(*item, now))
                for _, month, key, fires, by_rule in self.waiting(now)]
        jobs += [(f"{month} download", build) for month, build in self.downloads]
        for name, build in jobs:
            if time.monotonic() - started >= seconds:
                left += 1
                continue
            try:
                build()
                built.append(name)
            except (OSError, ValueError, KeyError, sqlite3.Error, pa.ArrowException) as error:
                # The files of this month from before stay, and the next update tries again.
                failed.append(name)
                print(f"Month {name} not built: {type(error).__name__} ({error})", flush=True)
        if jobs:
            print(f"Months: {len(built)} built, {len(failed)} failed, {left} waiting, "
                  f"{time.monotonic() - started:.1f}s", flush=True)
        return built, left

    def prune(self, used):
        """Forget the files of a month that no kept version shows. Return the objects that are still in use."""
        if not self.folder.is_dir():
            return set()
        keep = {*used, *self.current(False).values(), *self.current(True).values()}
        objects = set()
        for path in self.folder.glob("*.json"):
            if path.name in (CURRENT, CURRENT_LARGE):
                continue
            if path.stem in keep:
                objects.update(read_json(path)["objects"])
            else:
                path.unlink()
        return objects
