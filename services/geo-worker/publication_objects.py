"""Publish immutable files by checksum and collect retired publication objects."""

import hashlib
import os
import re
from pathlib import Path

from publication_files import read_json, sync, sync_batch, write_json

GRACE_SECONDS = 600
SWEEP_SECONDS = 300
BUCKET = re.compile(r"[0-9a-f]{2}")
NAME = re.compile(r"[0-9a-f]{64}-[A-Za-z0-9][A-Za-z0-9._-]*")


def object_path(name, checksum):
    filename = f"{checksum}-{Path(name).name}"
    if not NAME.fullmatch(filename):
        raise ValueError(f"Invalid publication object name: {name}")
    return f"o/{checksum[:2]}/{filename}"


def snapshot_file(version, files, name):
    record = files[name]
    return version.parents[1] / record["path"] if "path" in record else version / name


class ObjectStore:
    def __init__(self, root, stage, known=()):
        self.root = root
        self.stage = stage
        self.known = set(known)
        self.pending = set()
        self.visible_buckets = set()

    def add(self, name, info, source):
        path = object_path(name, info["sha256"])
        target = self.stage / path
        # Known paths came from a retained snapshot or catalogue. The
        # publisher lock prevents pruning while their references are reused.
        if path not in self.known and path not in self.pending:
            visible = self.root / path
            if visible.is_file():
                self.visible_buckets.add(visible.parent)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                source(target)
                self.pending.add(path)
        return {**info, "path": path}

    def bytes(self, name, value):
        info = {"bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
        return self.add(name, info, lambda target: target.write_bytes(value))

    def commit(self):
        if not self.pending and not self.visible_buckets:
            return
        if self.pending:
            sync_batch(self.stage)
        buckets = set()
        for path in sorted(self.pending):
            target = self.root / path
            if target.parent not in buckets:
                target.parent.mkdir(parents=True, exist_ok=True)
                buckets.add(target.parent)
            (self.stage / path).rename(target)
        for bucket in buckets | self.visible_buckets:
            sync(bucket)
        sync(self.root / "o")
        sync(self.root)
        self.known.update(self.pending)
        self.pending.clear()
        self.visible_buckets.clear()


class Retirement:
    def __init__(self, work, now):
        self.path = work / "retired.json"
        self.now = now
        self.previous = read_json(self.path) if self.path.is_file() else {}
        self.state = self.previous.copy()

    def expired(self, kind, candidates):
        previous = self.previous.get(kind, {})
        waiting = {}
        for key in candidates:
            since = previous.get(key, self.now)
            if since <= self.now - GRACE_SECONDS:
                yield key
            else:
                waiting[key] = since
        self.state[kind] = waiting

    def sweep_objects(self, root, references):
        if not (root / "o").is_dir() or self.now < self.previous.get("swept", 0) + SWEEP_SECONDS:
            return
        live = references()
        candidates = (
            f"o/{bucket.name}/{entry.name}"
            for bucket in (root / "o").iterdir() if BUCKET.fullmatch(bucket.name) and bucket.is_dir()
            for entry in bucket.iterdir() if NAME.fullmatch(entry.name)
            and f"o/{bucket.name}/{entry.name}" not in live
        )
        buckets = set()
        for name in self.expired("objects", candidates):
            path = root / name
            path.unlink()
            buckets.add(path.parent)
        for bucket in buckets:
            sync(bucket)
        self.state["swept"] = self.now

    def commit(self):
        if self.state != self.previous:
            temp = self.path.with_name(".retired.tmp")
            write_json(temp, self.state)
            sync(temp)
            os.replace(temp, self.path)
            sync(self.path.parent)
