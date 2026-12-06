"""Deterministic serialization and durable publication writes."""

import ctypes
import hashlib
import json
import os
from pathlib import Path

from publication_rows import compact


def digest(value):
    return hashlib.sha256(compact(value).encode("utf-8")).hexdigest()


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def read_json(path):
    with path.open(encoding="utf-8") as file:
        return json.load(file)


def write_json(path, value):
    path.write_text(compact(value) + "\n", encoding="utf-8")


def sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_tree(path):
    for directory, _, files in os.walk(path, topdown=False):
        folder = Path(directory)
        for file in files:
            entry = folder / file
            # Aliases can point to their final location before a staged tree is promoted.
            if not entry.is_symlink() and entry.stat().st_nlink == 1:
                sync(entry)
        sync(folder)


def sync_batch(path):
    """Flush staged files and directory entries on the publication filesystem."""
    syncfs = getattr(ctypes.CDLL(None, use_errno=True), "syncfs", None)
    if syncfs is None:
        sync_tree(path)
        return
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if syncfs(fd) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), path)
    finally:
        os.close(fd)
