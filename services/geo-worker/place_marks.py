"""Mark satellite pixels on recorded forest, and pixels at places that are hot all year.

Both lists are optional files on the host and never leave it. The Fire Map uses
the marks to choose which hotspots count, and publishes no boundary, name or mark.
"""

import json
import os
import time
from datetime import datetime, timedelta
from pathlib import Path

import shapely

from footprint_raster import open_grid, tree_cover_share
from pixel_footprints import RECTANGLE_METHODS
from publication_files import read_json
from steady_heat import SteadyPlaces

# The same share as the tree-cover rule: at least half of the pixel.
MINIMUM_SHARE = 50
DAY = """
    SELECT e.detection_id, e.observed_at, e.footprint_method,
           ST_AsBinary(COALESCE(e.generated_footprint, ST_Multi(n.footprint))) AS shape
    FROM detection_enrichment e
    LEFT JOIN lsasaf_footprints n ON (n.detection_id, n.slot) = (e.detection_id, e.observed_at)
    WHERE e.observed_at >= %s AND e.observed_at < %s AND e.footprint_method IS NOT NULL
"""
BATCH = """jsonb_to_recordset(%s) AS batch(detection_id bigint, observed_at timestamptz, inside boolean)"""
REMOVE = f"""
    DELETE FROM {{table}} m USING {BATCH}
    WHERE (m.detection_id, m.observed_at) = (batch.detection_id, batch.observed_at) AND NOT batch.inside
"""
# A mark that stays the same writes nothing, so its day is not published again.
ADD = f"""
    INSERT INTO {{table}} AS m (detection_id, observed_at, layer_version)
    SELECT detection_id, observed_at, %s FROM {BATCH} WHERE inside
    ON CONFLICT (detection_id, observed_at) DO UPDATE SET layer_version = excluded.layer_version
    WHERE m.layer_version <> excluded.layer_version
"""


class RecordedForest:
    table = "detection_recorded_forest"

    def __init__(self, path):
        self.version = Path(path).stem
        self.raster = open_grid(path)

    def inside(self, rows, shapes):
        shares = [tree_cover_share(self.raster, shape, rectangle=row["footprint_method"] in RECTANGLE_METHODS)
                  for row, shape in zip(rows, shapes)]
        return [share is not None and share >= MINIMUM_SHARE for share in shares]


class SteadyHeat:
    """A saved copy of the publisher's list. A fixed copy keeps past seasons comparable."""

    table = "detection_steady_heat"

    def __init__(self, path):
        self.version = Path(path).stem
        self.places = SteadyPlaces(read_json(Path(path))["cells"])

    def inside(self, rows, shapes):
        return self.places.holds_each(shapes).tolist()


def open_layers():
    return [layer(path) for layer, name in ((RecordedForest, "FIMRA_RECORDED_FOREST"), (SteadyHeat, "FIMRA_STEADY_PLACES"))
            if (path := os.environ.get(name))]


def mark(conn, layers, rows):
    """Store which of these pixels lie inside each layer. Return how many do."""
    rows = [row for row in rows if row["shape"] is not None]
    if not rows or not layers:
        return {}
    shapes, counts = shapely.from_wkb([row["shape"] for row in rows]), {}
    for layer in layers:
        inside = layer.inside(rows, shapes)
        batch = json.dumps([{"detection_id": row["detection_id"], "observed_at": row["observed_at"].isoformat(),
                             "inside": held} for row, held in zip(rows, inside)])
        conn.execute(REMOVE.format(table=layer.table), (batch,))
        conn.execute(ADD.format(table=layer.table), (layer.version, batch))
        counts[layer.version] = sum(inside)
    return counts


def backfill(conn, layers, start, until, pause, lock):
    """Mark past pixels, newest day first. The publisher then rebuilds each day that changed."""
    day = until
    while day > start:
        day -= timedelta(days=1)
        first = datetime.fromisoformat(f"{day}T00:00:00+00:00")
        with lock(conn, wait=True), conn.transaction():
            rows = conn.execute(DAY, (first, first + timedelta(days=1))).fetchall()
            counts = mark(conn, layers, rows)
        found = ", ".join(f"{count:,} in {version}" for version, count in counts.items())
        print(f"{day}: {len(rows):,} detections, {found or 'none marked'}", flush=True)
        time.sleep(pause)
