"""Schedule, budget and retain the optical imagery attached to public events."""

import hashlib
import os
import re
import sqlite3
import tempfile
import time
from collections import Counter
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

from publication_files import digest, read_json, sync, write_json
from publication_optical import CODE_VERSION, SETTINGS_VERSION, Grid, OpticalSource, OpticalTimeout, OpticalUnavailable
from publication_rights import SENTINEL_CROP_SOURCE
from publication_rows import compact, utc_text

DEFAULT_TOTAL = 2 * 1024**3
DEFAULT_EVENT = 512 * 1024
DEFAULT_PER_CYCLE = 2
FILE = re.compile(r"[0-9a-f]{64}\.(webp|json)")
PERIODS = ("before", "during", "after")
# Smoke is part of the picture during a fire, and the scene classes often call it cloud.
MIN_QUALITY = {"before": .7, "during": .4, "after": .7}
GOOD_QUALITY = .9
TRIES = 4


def windows(first, last, cutoff):
    """Split the scenes by the times of detection. Heat can start some hours before it is first seen."""
    return {"before": (first - timedelta(days=45), first - timedelta(hours=12)),
            "during": (first, min(last + timedelta(hours=3), cutoff)),
            "after": (last + timedelta(hours=3), min(last + timedelta(days=45), cutoff))}


def manifest_files(name, manifest):
    return {name, *(file for crop in manifest["crops"].values() for file in crop["pictures"].values())}


def prune_crop_pool(work):
    pool = work / "optical-assets"
    count, size = 0, 0
    for path in pool.glob("*"):
        if not FILE.fullmatch(path.name):
            continue
        info = path.stat()
        if info.st_nlink == 1:
            path.unlink()
        else:
            count += 1
            size += info.st_size
    if pool.is_dir():
        sync(pool)
    return count, size


@contextmanager
def crop_publication(work, cutoff, options):
    pool = work / "optical-assets"
    pool.mkdir(exist_ok=True)
    sync(work)
    db = sqlite3.connect(work / "optical-checks.sqlite3")
    try:
        db.execute("""CREATE TABLE IF NOT EXISTS checked (
            id TEXT PRIMARY KEY, signature TEXT NOT NULL, next_check TEXT NOT NULL, turn INTEGER NOT NULL
        )""")
        crop = CropPublication(pool, db, cutoff, *options)
        yield crop
        db.execute("DELETE FROM checked WHERE next_check < ?", (utc_text(cutoff - timedelta(days=120)),))
        db.commit()
    finally:
        db.close()


class CropPublication:
    def __init__(self, pool, db, cutoff, total_limit, event_limit, per_cycle):
        self.pool, self.db, self.cutoff = pool, db, cutoff
        self.total_limit, self.event_limit = total_limit, event_limit
        self.used = sum(path.stat().st_size for path in pool.iterdir() if FILE.fullmatch(path.name))
        self.checks = {row[0]: row[1:] for row in db.execute("SELECT id, signature, next_check, turn FROM checked")}
        self.deadline = None
        self.remaining = per_cycle
        self.eligible = Counter()
        self.stats = Counter()

    def check_signature(self, row):
        key = row["event_id"]
        summary = row["summary"]
        checked = self.checks.get(key)
        signature = digest([SETTINGS_VERSION, row["footprint_key"], summary["first_seen"], summary["last_seen"]])
        if (not self.remaining or self.used >= self.total_limit
                or (self.deadline is not None and self.deadline - time.monotonic() < 5)):
            return None
        if checked and checked[0] == signature and checked[1] > utc_text(self.cutoff):
            return None
        return signature, checked[2] + 1 if checked and checked[0] == signature else 0

    def due(self, row):
        if check := self.check_signature(row):
            self.remaining -= 1
            return check

    def release(self, event_id, due):
        """Give the slot of an event that gets no pictures to the next one."""
        if due:
            self.remaining += 1
            self.checked(event_id, due, 30)

    def checked(self, event_id, due, retry_days):
        if due is not None:
            signature, turn = due
            self.db.execute("INSERT OR REPLACE INTO checked VALUES (?,?,?,?)",
                            (event_id, signature, utc_text(self.cutoff + timedelta(days=retry_days)), turn))

    def publication_assets(self, event_id, name):
        manifest = read_json(self.pool / name)
        links = {f"{event_id}/imagery/{asset}": self.pool / asset for asset in manifest_files(name, manifest)}
        return links, {SENTINEL_CROP_SOURCE["id"]}

    def update(self, event, bounds, previous, due):
        old = read_json(self.pool / previous) if previous else {}
        grid = Grid(tuple(old["bounds"])) if old.get("settings_version") == SETTINGS_VERSION else None
        if grid is None or not grid.holds(bounds):
            old, previous, grid = {}, None, Grid.around(bounds)
        if grid is None:
            self.stats["extent_too_large"] += 1
            self.checked(event["id"], due, 30)
            return None
        first, last = (datetime.fromisoformat(event[field]) for field in ("first_seen", "last_seen"))
        spans = windows(first, last, self.cutoff)
        crops = {period: crop for period, crop in old.get("crops", {}).items()
                 if spans[period][0] <= datetime.fromisoformat(crop["acquired_at"]) <= spans[period][1]}
        fallback = previous if crops == old.get("crops") else self.save(grid, crops, {})
        if due is None or (self.deadline and self.deadline - time.monotonic() < 5):
            return fallback

        self.stats["searched"] += 1
        if self.deadline is None:
            self.deadline = time.monotonic() + 55
        source, additions, complete = OpticalSource(self.deadline), {}, True
        for period in PERIODS:
            try:
                if found := self.search(source, grid, period, spans[period], crops.get(period), due[1]):
                    crops[period], files = found
                    additions.update(files)
            except (OpticalUnavailable, KeyError, TypeError, ValueError) as error:
                self.stats["timeouts" if isinstance(error, OpticalTimeout) else "unavailable_searches"] += 1
                complete = False
        # New scenes usually appear within a day. Settled fires need no further checks.
        age = self.cutoff - last
        retry_days = .25 if age < timedelta(days=10) else 2 if age < timedelta(days=50) else 365
        if complete:
            self.checked(event["id"], due, retry_days)
        else:
            # Read the same scenes again after an interrupted search.
            self.checked(event["id"], (due[0], due[1] - 1), .25)
        return (self.save(grid, crops, additions) if additions else None) or fallback

    def search(self, source, grid, period, window, saved, turn):
        """Prefer the scene closest to the fire, unless an earlier or later one is much clearer."""
        if window[0] >= window[1] or (period != "during" and saved and saved["quality"] >= GOOD_QUALITY):
            return None
        scenes = source.scenes(grid, window)
        if period != "after":
            scenes.reverse()
        if saved:
            scenes = [scene for scene in scenes if scene[0]["item_id"] != saved["item_id"]
                      and (period != "during" or scene[0]["acquired_at"] > saved["acquired_at"])]
        # Later turns reach the scenes that the first turn had no time to read.
        start = turn * TRIES % max(1, len(scenes))
        # During a fire, a newer picture is worth a little more cloud.
        needed, best = -.2 if period == "during" else .01, None
        for record, item in scenes[start:start + TRIES]:
            try:
                quality = source.quality(item, grid)
            except OpticalTimeout:
                raise
            except (OpticalUnavailable, KeyError, TypeError, ValueError):
                self.stats["unavailable_scenes"] += 1
                continue
            floor = max(MIN_QUALITY[period], saved["quality"] + needed if saved else 0)
            if quality >= floor and (best is None or quality > best[0]):
                best = quality, record, item
                if quality >= GOOD_QUALITY:
                    break
        if best is None:
            return None
        quality, record, item = best
        files, pictures = {}, {}
        for kind, data in source.pictures(item, grid).items():
            pictures[kind] = self.name(data, "webp")
            files[pictures[kind]] = data
        return {**record, "quality": quality, "read_at": utc_text(datetime.now(UTC)), "pictures": pictures,
                "credit": f"Contains modified Copernicus Sentinel data {record['acquired_at'][:4]}."}, files

    @staticmethod
    def name(data, suffix):
        return f"{hashlib.sha256(data).hexdigest()}.{suffix}"

    def save(self, grid, crops, additions):
        if not crops:
            return None
        manifest = {"schema_version": 2, "settings_version": SETTINGS_VERSION, "code_version": CODE_VERSION,
                    "crs": "EPSG:4326", "bounds": grid.bounds, "width": grid.width, "height": grid.height,
                    "crops": {period: crops[period] for period in PERIODS if period in crops}}
        data = (compact(manifest) + "\n").encode()
        name = self.name(data, "json")
        additions = {**additions, name: data}
        sizes, new = {}, {}
        for file in manifest_files(name, manifest):
            path = self.pool / file
            if path.is_file():
                sizes[file] = path.stat().st_size
            else:
                new[file] = additions[file]
                sizes[file] = len(new[file])
        if sum(sizes.values()) > self.event_limit:
            self.stats["event_cap_skips"] += 1
            return None
        delta = sum(len(data) for data in new.values())
        if delta and self.used + delta > self.total_limit:
            self.stats["budget_skips"] += 1
            return None
        if new:
            with tempfile.TemporaryDirectory(prefix="stage-optical-", dir=self.pool.parent) as folder:
                for file, data in new.items():
                    temp = Path(folder) / file
                    temp.write_bytes(data)
                    sync(temp)
                    os.replace(temp, self.pool / file)
                sync(self.pool)
            self.used += delta
        return name

    def health(self, count, size):
        work = self.pool.parent
        health = {
            "as_of": utc_text(self.cutoff), "assets": count, "bytes": size, "budget_bytes": self.total_limit,
            "event_cap_bytes": self.event_limit, "d2_large_by_first_seen_year": dict(sorted(self.eligible.items())),
            **dict(self.stats),
        }
        temp = work / ".imagery-health.json"
        write_json(temp, health)
        sync(temp)
        temp.replace(work / "imagery-health.json")
        sync(work)
