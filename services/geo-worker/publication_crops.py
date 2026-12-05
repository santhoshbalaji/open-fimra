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
from itertools import product
from pathlib import Path

from shapely.errors import GEOSException

from publication_files import digest, read_json, sync, write_json
from publication_optical import (
    CODE_VERSION, LANDSAT, MIN_CLEAR, MIN_DNBR, NBR, QUALITY, RGB, SENTINEL, SETTINGS_VERSION,
    Grid, OpticalSource, OpticalUnavailable,
    burn_scar, scene_record, webp,
)
from publication_rights import LANDSAT_SOURCE, SENTINEL_CROP_SOURCE
from publication_rows import compact, utc_text

DEFAULT_TOTAL = 2 * 1024**3
DEFAULT_EVENT = 128 * 1024
DEFAULT_PER_CYCLE = 2
FILE = re.compile(r"[0-9a-f]{64}\.(webp|geojson|json)")
SOURCES = {SENTINEL: SENTINEL_CROP_SOURCE, LANDSAT: LANDSAT_SOURCE}
PERIODS = ("before", "after")


def manifest_files(name, manifest):
    files = [name, *(crop["file"] for crop in manifest["crops"].values())]
    if (scar := manifest.get("burn_scar")) and scar["file"]:
        files.append(scar["file"])
    return set(files)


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


def select_crops(choices):
    # Prefer a usable same-sensor pair. Each candidate has already cleared
    # the quality of any existing crop on its side of the event.
    pairs = []
    for before, after in product(*(choices[period].values() for period in PERIODS)):
        if before[0]["collection"] != after[0]["collection"]:
            continue
        if before[2] is not None and after[2] is not None and (before[2].land & after[2].land).mean() < MIN_CLEAR:
            continue
        shares = before[0]["clear_share"], after[0]["clear_share"]
        pairs.append((min(shares), sum(shares), before, after))
    if pairs:
        _, _, before, after = max(pairs, key=lambda pair: pair[:2])
        return dict(zip(PERIODS, (before, after)))
    return {period: max(options.values(), key=lambda option: option[0]["clear_share"])
            for period, options in choices.items() if options}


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

    def checked(self, event_id, due, retry_days):
        if due is not None:
            signature, turn = due
            self.db.execute("INSERT OR REPLACE INTO checked VALUES (?,?,?,?)",
                            (event_id, signature, utc_text(self.cutoff + timedelta(days=retry_days)), turn))

    def publication_assets(self, event_id, name):
        manifest = read_json(self.pool / name)
        links = {f"{event_id}/imagery/{asset}": self.pool / asset for asset in manifest_files(name, manifest)}
        sources = {SOURCES[crop["collection"]]["id"] for crop in manifest["crops"].values()}
        return links, sources

    def update(self, event, bounds, previous, due):
        grid = Grid.around(bounds)
        if grid is None:
            self.stats["extent_too_large"] += 1
            self.checked(event["id"], due, 30)
            return None
        old = read_json(self.pool / previous) if previous else {}
        if previous and sum((self.pool / file).stat().st_size for file in manifest_files(previous, old)) > self.event_limit:
            old, previous = {}, None
        if old.get("settings_version") == SETTINGS_VERSION:
            stored = Grid(tuple(old["bounds"]), old["width"], old["height"])
            if grid.near(stored):
                grid = stored
            else:
                old, previous = {}, None
        else:
            old, previous = {}, None

        first, last = (datetime.fromisoformat(event[field]) for field in ("first_seen", "last_seen"))
        windows = {"before": (first - timedelta(days=45), first - timedelta(days=1)),
                   "after": (last + timedelta(days=1), min(last + timedelta(days=45), self.cutoff))}
        crops = {period: crop for period, crop in old.get("crops", {}).items()
                 if windows[period][0] <= datetime.fromisoformat(crop["acquired_at"]) <= windows[period][1]}
        valid_previous = previous if crops == old.get("crops") else None
        additions, readings = {}, {}
        scar = old.get("burn_scar") if valid_previous else None
        fallback = self.save(grid, crops, scar, {}) if previous and not valid_previous else valid_previous
        if due is None or (self.deadline and self.deadline - time.monotonic() < 5):
            return fallback

        self.stats["searched"] += 1
        _, turn = due
        if self.deadline is None:
            self.deadline = time.monotonic() + 55
        source = OpticalSource(self.deadline)
        periods = PERIODS if turn % 2 == 0 else tuple(reversed(PERIODS))
        choices = {period: {} for period in PERIODS}
        for period in periods:
            window = windows[period]
            old_crop = crops.get(period)
            if old_crop:
                choices[period][old_crop["collection"]] = old_crop, None, None
            if window[0] >= window[1] or (old_crop and old_crop["clear_share"] == 1):
                continue
            # Alternate the order so a slow mirror or date window cannot
            # consistently use the entire cycle's time.
            collections = (SENTINEL, LANDSAT) if turn % 2 == 0 else (LANDSAT, SENTINEL)
            for collection in collections:
                try:
                    candidates = source.candidates(collection, grid, window, turn)
                    for item in candidates:
                        try:
                            record = scene_record(item)
                            if old_crop and all(old_crop[field] == value for field, value in record.items()):
                                continue
                            sample = source.sample(item, grid, utc_text(datetime.now(UTC)))
                            if sample is None:
                                continue
                            share = round(sample.share, 4)
                            previous_choice = choices[period].get(collection)
                            if (old_crop and share <= old_crop["clear_share"]) or (
                                previous_choice and share <= previous_choice[0]["clear_share"]
                            ):
                                continue
                            choices[period][collection] = {**record, "clear_share": share}, item, sample
                            if share == 1:
                                break
                        except (OpticalUnavailable, KeyError, TypeError, ValueError):
                            self.stats["unavailable_candidates"] += 1
                except (OpticalUnavailable, KeyError, TypeError, ValueError):
                    self.stats["unavailable_searches"] += 1
                if time.monotonic() >= self.deadline:
                    break

        for period, (record, item, sample) in select_crops(choices).items():
            if sample is None:
                continue
            image = webp(sample)
            file = self.name(image, "webp")
            collection = record["collection"]
            additions[file] = image
            readings[period] = item, sample
            crops[period] = {
                **record, "read_at": sample.read_at, "file": file,
                "sha256": file.split(".")[0], "assets": (*RGB, *QUALITY[collection]),
                "credit": (f"Contains modified Copernicus Sentinel data {record['acquired_at'][:4]}."
                           if collection == SENTINEL else LANDSAT_SOURCE["credit"]),
            }

        if readings:
            scar = None
        if len(crops) == 2 and not scar and crops["before"]["collection"] == crops["after"]["collection"]:
            try:
                for period, crop in crops.items():
                    if period not in readings:
                        item = source.item(crop)
                        sample = source.sample(item, grid, utc_text(datetime.now(UTC)))
                        if sample is None:
                            raise OpticalUnavailable
                        readings[period] = item, sample
                before, after = (source.nbr(readings[period][0], grid, readings[period][1]) for period in PERIODS)
                overlap, vector = burn_scar(before, after, grid)
                if overlap is not None:
                    file = self.name(vector, "geojson") if vector else None
                    if file:
                        additions[file] = vector
                    scar = {"file": file, "clear_overlap": overlap, "threshold": MIN_DNBR, "assets": NBR,
                            "read_at": utc_text(datetime.now(UTC))}
            except (GEOSException, OpticalUnavailable, KeyError, TypeError, ValueError):
                self.stats["unavailable_pairs"] += 1
        retry_days = 2 if self.cutoff - last < timedelta(days=66) else 30
        self.checked(event["id"], due, retry_days)
        result = self.save(grid, crops, scar, additions) or fallback
        if result is None and len(crops) == 2:
            # A large pair may exceed a byte cap even when one crop fits.
            for period, crop in sorted(crops.items(), key=lambda pair: -pair[1]["clear_share"]):
                result = self.save(grid, {period: crop}, None, additions)
                if result:
                    break
        return result

    @staticmethod
    def name(data, suffix):
        return f"{hashlib.sha256(data).hexdigest()}.{suffix}"

    def save(self, grid, crops, scar, additions):
        if not crops:
            return None
        manifest = {"schema_version": 1, "settings_version": SETTINGS_VERSION, "code_version": CODE_VERSION,
                    "mask": "webp_alpha", "crs": "EPSG:4326", "bounds": grid.bounds, "width": grid.width, "height": grid.height,
                    "crops": crops, "burn_scar": scar}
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
