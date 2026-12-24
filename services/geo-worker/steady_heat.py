"""Find places that are hot in most months, such as mines, steel works and power stations.

A fire burns for days. An industrial site is warm all year, so satellites report
it again and again. The rule works on 500 m cells of the equal-area grid used by
fixed-heat review. A cell is steady when the 1.5 km square around it had VIIRS
heat on many different days, spread over many months, including the wet season.
"""

import io
import os
from datetime import UTC, date, timedelta

import numpy as np
from pyproj import Transformer
from shapely import STRtree, area, box, intersection, points, transform

from publication_files import digest, read_json, sync, write_json

VERSION = "steady-heat-v1"
FILE = "steady-heat.json"
CELL_METRES = 500
ARCHIVE_START = date(2024, 1, 1)
OWN_DAYS, NEAR_DAYS, NEAR_MONTHS = 5, 30, 12
# At least one hot month must fall in the wet season, when vegetation rarely burns.
WET_MONTHS = (7, 8, 9, 10)
MIN_SHARE = 0.5
GRID = Transformer.from_crs(4326, 6933, always_xy=True)
# Pack a cell and a day number into one integer to keep the archive small in memory.
ROWS, DAY_BITS = 40_000, 14
OFFSET = ROWS * ROWS + ROWS // 2

CELL_DAYS = """
COPY (
    SELECT ST_X(geom), ST_Y(geom), observed_at::date - '{base}'::date
    FROM detections
    WHERE workspace_id IS NULL AND source = 'firms' AND instrument = 'VIIRS'
      AND observed_at >= '{start}' AND observed_at < '{end}'
) TO STDOUT (FORMAT csv)
"""


def month_start(day):
    return day.replace(day=1)


def archive_cell_days(db, until):
    found = [np.empty(0, dtype=np.int64)]
    start = ARCHIVE_START
    with db.cursor() as cursor:
        while start < until:
            end = month_start(start + timedelta(days=32))
            data = io.BytesIO()
            query = CELL_DAYS.format(base=ARCHIVE_START, start=f"{start}T00:00:00Z", end=f"{end}T00:00:00Z")
            with cursor.copy(query) as rows:
                for chunk in rows:
                    data.write(chunk)
            if data.tell():
                data.seek(0)
                lon, lat, day = np.loadtxt(data, delimiter=",", ndmin=2, unpack=True)
                found.append(cell_days(lon, lat, day))
            start = end
    return np.unique(np.concatenate(found))


def cell_days(lon, lat, day):
    x, y = GRID.transform(lon, lat)
    cells = (np.floor(np.divide(x, CELL_METRES)).astype(np.int64) * ROWS
             + np.floor(np.divide(y, CELL_METRES)).astype(np.int64) + OFFSET)
    return np.unique(cells << DAY_BITS | np.asarray(day, dtype=np.int64))


def steady_cells(packed):
    """Apply the rule to sorted unique cell-days and return grid positions."""
    if not len(packed):
        return []
    cells, days = packed >> DAY_BITS, packed & (1 << DAY_BITS) - 1
    unique, counts = np.unique(cells, return_counts=True)
    centres = unique[counts >= OWN_DAYS]
    if not len(centres):
        return []
    near = []
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            wanted = cells + dx * ROWS + dy
            index = np.minimum(np.searchsorted(centres, wanted), len(centres) - 1)
            hit = centres[index] == wanted
            near.append(index[hit] << DAY_BITS | days[hit])
    near = np.unique(np.concatenate(near))
    index, days = near >> DAY_BITS, near & (1 << DAY_BITS) - 1
    months = (np.datetime64(ARCHIVE_START) + days).astype("datetime64[M]").astype(np.int64)
    observed = np.unique(index << DAY_BITS | months)
    wet = np.isin((observed & (1 << DAY_BITS) - 1) % 12 + 1, WET_MONTHS)

    def count(values):
        return np.bincount(values, minlength=len(centres))

    kept = centres[(count(index) >= NEAR_DAYS) & (count(observed >> DAY_BITS) >= NEAR_MONTHS)
                   & (count(observed[wet] >> DAY_BITS) >= 1)] - OFFSET
    y = (kept + ROWS // 2) % ROWS - ROWS // 2
    return np.stack([(kept - y) // ROWS, y], 1).tolist()


class SteadyPlaces:
    def __init__(self, cells):
        self.digest = digest([VERSION, cells])
        self.count = len(cells)
        x, y = np.array(cells, dtype=float).reshape(-1, 2).T * CELL_METRES
        self.cells = STRtree(box(x, y, x + CELL_METRES, y + CELL_METRES))

    def holds(self, shape):
        """Report whether steady cells cover at least half of a WGS 84 outline."""
        return bool(self.holds_each([shape])[0])

    def holds_each(self, shapes):
        metric = transform(np.asarray(shapes, dtype=object), GRID.transform, interleaved=False)
        shape, cell = self.cells.query(metric, predicate="intersects")
        covered = np.bincount(shape, area(intersection(metric[shape], self.cells.geometries[cell])), len(metric))
        size = area(metric)
        return (size > 0) & (covered >= MIN_SHARE * size)

    def holds_points(self, lonlat):
        x, y = GRID.transform(*map(list, zip(*lonlat)))
        inside = np.unique(self.cells.query(points(x, y), predicate="intersects")[0])
        return len(inside) >= MIN_SHARE * len(lonlat)


def steady_places(db, work, cutoff):
    """Read the catalogue for this month. Build it from the archive when the month changes.

    A new catalogue re-renders every event page, so a monthly refresh keeps that work rare.
    """
    until = month_start(cutoff.astimezone(UTC).date())
    path = work / FILE
    identity = {"version": VERSION, "until": until.isoformat()}
    saved = read_json(path) if path.is_file() else {}
    if {key: saved.get(key) for key in identity} != identity:
        saved = {**identity, "cells": steady_cells(archive_cell_days(db, until))}
        temporary = path.with_name(f".{FILE}")
        write_json(temporary, saved)
        sync(temporary)
        os.replace(temporary, path)
        sync(work)
        print(f"Steady heat: {len(saved['cells']):,} cells from the archive before {until}", flush=True)
    return SteadyPlaces(saved["cells"])
