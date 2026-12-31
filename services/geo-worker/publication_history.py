"""Small spatial summaries built from finished public calendar months."""

import gzip
import json
import math
import sqlite3
import tempfile
import time
from collections import defaultdict
from contextlib import closing
from datetime import datetime
from pathlib import Path

import numpy as np

from publication_area_cache import ARCHIVE_START, IST
from publication_files import read_json
from publication_months import instants, json_bytes, utc_days
from publication_objects import ObjectStore
from publication_parks import COLUMNS, month_other_land
from publication_recurrence import season_coverage
from publication_rows import compact

SCHEMA = 1
INDEX = "history/index.json"
STEPS = 224
TILE_LIMIT = 250_000
SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS months (month TEXT PRIMARY KEY, boxes TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cells (
    tile TEXT NOT NULL, month TEXT NOT NULL, input TEXT NOT NULL, cells TEXT NOT NULL,
    PRIMARY KEY (tile, month)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS cells_month ON cells (month);
CREATE TABLE IF NOT EXISTS tiles (tile TEXT PRIMARY KEY, info TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS parks (month TEXT PRIMARY KEY, input TEXT NOT NULL, counts TEXT NOT NULL);
"""


def longitude_steps(south):
    return round(STEPS * math.cos(math.radians(south + 0.5)))


def coordinates(box):
    return [offset + np.array(box[key], dtype=np.float64) / box["steps"]
            for offset, key in ((box["west"], "x"), (box["south"], "y"))]


def point_cells(box):
    east_steps = longitude_steps(box["south"])
    x, y = [np.minimum(np.array(box[key], dtype=np.int64) * steps // box["steps"], steps - 1)
            for key, steps in (("x", east_steps), ("y", STEPS))]
    cells, count = np.unique(y * east_steps + x, return_counts=True)
    return list(zip(cells.tolist(), count.tolist(), strict=True))


def season_info(archive, cutoff, months):
    spans = []
    for month in months:
        first, end = instants(month)
        if spans and first == spans[-1][1]:
            spans[-1] = (spans[-1][0], end)
        else:
            spans.append((first, end))
    included = {
        day: [(satellite, max(first, start), min(last, end))
              for satellite, first, last in windows for start, end in spans if max(first, start) < min(last, end)]
        for day, windows in archive.items()
    }
    return season_coverage(included, cutoff)


class History:
    def __init__(self, root):
        self.root = root
        self.work = root / ".publisher"
        self.path = self.work / f"viewer-history-v{SCHEMA}.sqlite3"

    def state(self, parks_key=None):
        if not self.path.is_file():
            return {}, {}, {}
        with closing(sqlite3.connect(self.path)) as db:
            ready = db.execute("SELECT 1 FROM settings WHERE key = 'grid_ready'").fetchone()
            months = dict(db.execute("SELECT month, boxes FROM months ORDER BY month")) if ready else {}
            tiles = {tile: json.loads(info) for tile, info in db.execute("SELECT tile, info FROM tiles ORDER BY tile")}
            parks = {}
            if parks_key:
                parks = {month: json.loads(info) for month, info in db.execute(
                    "SELECT month, counts FROM parks WHERE input LIKE ? ORDER BY month", (parks_key + ":%",))}
        return months, tiles, parks

    def tile_objects(self):
        if not self.path.is_file():
            return set()
        with closing(sqlite3.connect(self.path)) as db:
            return {json.loads(info)["path"] for info, in db.execute("SELECT info FROM tiles")}

    def ready(self, month_rows, cutoff, parks, enabled):
        months, tiles, counts = self.state(parks.identity if parks else None)
        wanted = self.month_inputs(month_rows)
        running = cutoff.astimezone(IST).strftime("%Y-%m")
        months = {month: boxes for month, boxes in months.items() if month < running
                  and month in wanted and wanted[month]["boxes"] == boxes and wanted[month]["until"] is None}
        counts = {month: row for month, row in counts.items() if month in wanted
                  and row["boxes"] == wanted[month]["boxes"] and row["until"] == wanted[month]["until"]}
        return months if enabled else {}, tiles if enabled else {}, counts

    def month_inputs(self, rows):
        return {row["month"]: {**read_json(self.root / row["file"]),
                               "revision": row.get("revision", row["file"]),
                               "activity_days": row.get("activity_days")} for row in rows}

    def write(self, output, state, archive, cutoff):
        months, tiles, _ = state
        files = {}
        for key, info in tiles.items():
            output.files[f"history/{key}.json"] = info
            files[key] = info["path"]
        coverage_months = list(months)
        coverage = season_info(archive, cutoff, coverage_months)
        output.put(INDEX, 50_000, {
            "schema_version": SCHEMA, "timezone": IST.key,
            "first_month": coverage_months[0] if coverage_months else None,
            "last_month": coverage_months[-1] if coverage_months else None,
            "months": coverage_months, "seasons": coverage, "tiles": files,
        })

    def prepare(self, month_rows, day_paths, parks, enabled, cutoff, seconds, expected=None):
        """Update at most one calendar month after the live update. Return the month it built."""
        if seconds <= 0:
            return None
        started = time.monotonic()
        self.work.mkdir(exist_ok=True)
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript(SCHEMA_SQL)
            stored = dict(db.execute("SELECT month, boxes FROM months"))
            park_inputs = dict(db.execute("SELECT month, input FROM parks")) if parks else {}
            wanted = self.month_inputs(month_rows)
            running = cutoff.astimezone(IST).date().isoformat()[:7]
            finished = {month for month, row in wanted.items() if month < running and row["until"] is None}
            stale = stored.keys() - finished
            first_build = enabled and db.execute("SELECT 1 FROM settings WHERE key = 'grid_ready'").fetchone() is None
            expected = {month for month in expected if month < running} if expected is not None else finished
            with tempfile.TemporaryDirectory(prefix="stage-history-", dir=self.work) as stage, db:
                store = ObjectStore(self.root, Path(stage))
                changed = set()
                for month in stale:
                    changed.update(tile for tile, in db.execute("SELECT tile FROM cells WHERE month = ?", (month,)))
                    db.execute("DELETE FROM cells WHERE month = ?", (month,))
                    db.execute("DELETE FROM months WHERE month = ?", (month,))
                if parks:
                    db.executemany("DELETE FROM parks WHERE month = ?", [(month,) for month in park_inputs.keys() - wanted])
                jobs = []
                for month, row in sorted(wanted.items(), reverse=True):
                    key = f'{parks.identity}:{row["revision"]}' if parks else None
                    grid = enabled and month < running and row["until"] is None and stored.get(month) != row["boxes"]
                    if grid or (parks and park_inputs.get(month) != key):
                        jobs.append((month in stored or month in park_inputs, month, row, grid, key))
                # Give the running month immediate park counts, then fill missing history first.
                jobs.sort(key=lambda item: (item[1] != running, item[0]))
                built = None
                if jobs and time.monotonic() - started < seconds:
                    _, month, row, grid, key = jobs[0]
                    boxes = read_json(self.root / row["boxes"])
                    built = month
                    if grid:
                        changed.update(self.update_cells(db, month, boxes))
                        db.execute("INSERT OR REPLACE INTO months VALUES (?, ?)", (month, row["boxes"]))
                    if parks and park_inputs.get(month) != key:
                        counts = np.zeros((len(parks.public), len(COLUMNS)), dtype=np.int64)
                        for path in boxes.values():
                            parks.month_points(counts, *coordinates(read_json(self.root / path)))
                        start, stop = instants(month)
                        until = row["until"]
                        own_days = self.activity_paths(row, day_paths)
                        if own_days:
                            month_other_land(parks, counts, own_days, max(start, ARCHIVE_START),
                                             datetime.fromisoformat(until) if until else stop, until is not None)
                        db.execute("INSERT OR REPLACE INTO parks VALUES (?, ?, ?)",
                                   (month, key, compact({"counts": [
                                       [*row[:2], row[2] if own_days else None] for row in counts.tolist()
                                   ], "until": until, "boxes": row["boxes"]})))
                if first_build:
                    prepared = {month for month, boxes in db.execute("SELECT month, boxes FROM months")
                                if boxes == wanted[month]["boxes"]}
                    # Hold the first grid until every finished month is ready. This avoids
                    # publishing and retaining a different copy of each square for every month.
                    if expected <= prepared:
                        changed.update(tile for tile, in db.execute("SELECT DISTINCT tile FROM cells"))
                        db.execute("INSERT INTO settings VALUES ('grid_ready')")
                    else:
                        changed.clear()
                for tile in sorted(changed):
                    self.update_tile(db, store, tile)
                store.commit()
        if built or changed:
            print(f"Viewer history: {built or 'coverage'}, {len(changed)} squares, "
                  f"{time.monotonic() - started:.1f}s", flush=True)
        return built

    def activity_paths(self, row, current):
        paths = row["activity_days"]
        if paths is not None:
            paths = [self.root / path for path in paths]
            return paths if all((path / "activity.parquet").is_file() for path in paths) else []
        # Month records written before park counts used the same private day
        # artifacts but did not record their paths.
        return [current[str(day)] for day in utc_days(row["month"]) if str(day) in current]

    def update_cells(self, db, month, boxes):
        previous = dict(db.execute("SELECT tile, input FROM cells WHERE month = ?", (month,)))
        changed = {tile for tile in boxes.keys() | previous.keys() if boxes.get(tile) != previous.get(tile)}
        for tile in sorted(changed):
            if tile in boxes:
                cells = point_cells(read_json(self.root / boxes[tile]))
                db.execute("INSERT OR REPLACE INTO cells VALUES (?, ?, ?, ?)", (tile, month, boxes[tile], compact(cells)))
            else:
                db.execute("DELETE FROM cells WHERE tile = ? AND month = ?", (tile, month))
        return changed

    def update_tile(self, db, store, tile):
        west, south = map(int, tile.split("_"))
        cells = defaultdict(list)
        months = []
        for month, values in db.execute("SELECT month, cells FROM cells WHERE tile = ? ORDER BY month", (tile,)):
            for cell, count in json.loads(values):
                cells[cell].extend((len(months), count))
            months.append(month)
        if not months:
            db.execute("DELETE FROM tiles WHERE tile = ?", (tile,))
            return
        payload = json_bytes({
            "schema_version": SCHEMA, "west": west, "south": south, "columns": longitude_steps(south),
            "rows": STEPS, "months": months, "cells": [[cell, *cells[cell]] for cell in sorted(cells)],
        })
        compressed = len(gzip.compress(payload, compresslevel=5, mtime=0))
        if compressed > TILE_LIMIT:
            raise ValueError(f"History square {tile} exceeds the compressed budget")
        info = {**store.bytes(f"{tile}.json", payload), "gzip_bytes": compressed}
        db.execute("INSERT OR REPLACE INTO tiles VALUES (?, ?)", (tile, compact(info)))
