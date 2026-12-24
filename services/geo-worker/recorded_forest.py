"""Mark satellite pixels that lie on recorded forest, from a private grid on the host.

The grid never leaves the host. The Fire Map uses the marks to choose which
hotspots count, and publishes no forest boundary, name or mark.
"""

import json
import os
import time
from datetime import datetime, timedelta
from pathlib import Path

import shapely

from footprint_raster import open_grid, tree_cover_share
from pixel_footprints import RECTANGLE_METHODS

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
    DELETE FROM detection_recorded_forest f USING {BATCH}
    WHERE (f.detection_id, f.observed_at) = (batch.detection_id, batch.observed_at) AND NOT batch.inside
"""
# A mark that stays the same writes nothing, so its day is not published again.
ADD = f"""
    INSERT INTO detection_recorded_forest AS f (detection_id, observed_at, layer_version)
    SELECT detection_id, observed_at, %s FROM {BATCH} WHERE inside
    ON CONFLICT (detection_id, observed_at) DO UPDATE SET layer_version = excluded.layer_version
    WHERE f.layer_version <> excluded.layer_version
"""


class RecordedForest:
    def __init__(self, path):
        self.version = Path(path).stem
        self.raster = open_grid(path)

    def mark(self, conn, rows):
        """Store which of these pixels lie on recorded forest. Return how many do."""
        checked = []
        for row in rows:
            if row["shape"] is None:
                continue
            share = tree_cover_share(self.raster, shapely.from_wkb(row["shape"]),
                                     rectangle=row["footprint_method"] in RECTANGLE_METHODS)
            checked.append({"detection_id": row["detection_id"], "observed_at": row["observed_at"].isoformat(),
                            "inside": share is not None and share >= MINIMUM_SHARE})
        if not checked:
            return 0
        batch = json.dumps(checked)
        conn.execute(REMOVE, (batch,))
        conn.execute(ADD, (self.version, batch))
        return sum(row["inside"] for row in checked)


def open_layer(path=None):
    path = path or os.environ.get("FIMRA_RECORDED_FOREST")
    return RecordedForest(path) if path else None


def backfill(conn, layer, start, until, pause, lock):
    """Mark past pixels, newest day first. The publisher then rebuilds each day that changed."""
    day = until
    while day > start:
        day -= timedelta(days=1)
        first = datetime.fromisoformat(f"{day}T00:00:00+00:00")
        with lock(conn, wait=True), conn.transaction():
            rows = conn.execute(DAY, (first, first + timedelta(days=1))).fetchall()
            inside = layer.mark(conn, rows)
        print(f"{day}: {inside:,} of {len(rows):,} detections on recorded forest ({layer.version})", flush=True)
        time.sleep(pause)
