"""Compare public URL and payload churn using deterministic synthetic assets.

Run with the geo-worker's Python environment. No database or disk fixture is
needed. The object inventory uses the publisher's address and event routing
functions. File sizes are raw response bodies, before HTTP compression.
"""

import base64
import hashlib
from datetime import date, timedelta

from publication_events import id_shards, json_bytes, write_event_index
from publication_formats import FILES, MAP_RESOLUTIONS
from publication_objects import object_path


class Payloads:
    def __init__(self):
        self.sizes = {}

    def bytes(self, name, payload):
        checksum = hashlib.sha256(payload).hexdigest()
        path = object_path(name, checksum)
        self.sizes[path] = len(payload)
        return {"path": path, "sha256": checksum, "bytes": len(payload)}


def blob(name, revision, size):
    return hashlib.sha256(f"{name}:{revision}".encode()).digest() * (size // 32)


def summarize(rows):
    return f"{len(rows):,} URLs / {sum(rows.values()):,} B"


def snapshot(store, existing, stamp, changed):
    start = date(2023, 11, 1)
    day_names = [f"daily/{start + timedelta(days=day)}/{name}" for day in range(1040) for name in FILES]
    month_names = [f"monthly/{2023 + month // 12}-{month % 12 + 1:02}/{name}"
                   for month in range(10, 46) for name in FILES]
    current_month = (start + timedelta(days=1039)).isoformat()[:7]
    areas = [f"areas/district/{district}/{file}" for district in range(1000, 1850)
             for file in ["summary.json", *(f"seasons/{year}.json" for year in range(2020, 2025))]]
    extras = ["hotspots-24h.geojson", "hotspots-7d.fgb", *(f"h3-r{n}.json" for n in MAP_RESOLUTIONS),
              "areas/index.json", "areas/states.json", "areas/india/summary.json",
              "seasons/2024/summary.json", "freshness.json", "rights.json", "changes.ndjson.gz", "agency-observations.ndjson.gz"]
    files = {}
    for names, size in ((day_names, 146_000), (month_names, 3_360_000), (areas, 4096), (extras, 2048)):
        for name in names:
            if existing and name not in changed:
                files[name] = existing[name]
            else:
                # Representative shared README bytes across periods.
                source = "README.txt" if name.endswith("/README.txt") else name
                length = 512 if source == "README.txt" else 800_000 if name.startswith(f"monthly/{current_month}/") else size
                files[name] = store.bytes(name, blob(source, stamp, length))
    archive = {name: {key: info[key] for key in ("bytes", "sha256")}
               for name, info in files.items() if name.startswith(("daily/", "monthly/"))}
    files["downloads.json"] = store.bytes("downloads.json", json_bytes(archive))
    legacy = {name: info["bytes"] for name, info in files.items() if name != "downloads.json"}
    legacy["downloads.json"] = len(json_bytes({name: record["bytes"] for name, record in archive.items()}))
    original = {name: {key: info[key] for key in ("sha256", "bytes")} for name, info in files.items()}
    original["downloads.json"] = {"sha256": "0" * 64, "bytes": legacy["downloads.json"]}
    legacy["manifest.json"] = len(json_bytes({"version": stamp, "files": original}))
    manifest = len(json_bytes({"asset_layout": 1, "version": stamp, "files": files}))
    return files, legacy, manifest


def main():
    store = Payloads()
    base, _, _ = snapshot(store, {}, "baseline", ())
    newest_day = max(name.split("/")[1] for name in base if name.startswith("daily/"))
    today = {name for name in base if name.startswith((f"daily/{newest_day}/", f"monthly/{newest_day[:7]}/"))
             and not name.endswith("README.txt")}
    today.update({"hotspots-24h.geojson", "hotspots-7d.fgb", *(f"h3-r{n}.json" for n in MAP_RESOLUTIONS),
                  "areas/states.json", "areas/india/summary.json", "seasons/2024/summary.json",
                  "changes.ndjson.gz", "agency-observations.ndjson.gz"})
    today.update(f"areas/district/{district}/summary.json" for district in range(1000, 1008))
    clock = {"areas/index.json", "freshness.json"}
    for label, changed in (("Today's data", today | clock), ("Idle tick", clock | {"changes.ndjson.gz"}),
                           ("Event tick map", clock)):
        before = set(store.sizes)
        base, legacy, manifest = snapshot(store, base, label, changed)
        objects = {path: size for path, size in store.sizes.items() if path not in before}
        print(f"{label}: {summarize(legacy)} before -> {summarize({**objects, 'manifest': manifest})} after")

    entries = {}
    for number in range(65536):
        token = base64.b32encode(number.to_bytes(2, "big") + bytes(14)).decode().rstrip("=")
        entries[f"IN-2026-{token}"] = hashlib.sha256(token.encode()).hexdigest()
    event_store = Payloads()
    _, branches = write_event_index(event_store, entries, set(), {})
    before = set(event_store.sizes)
    dossiers = {}
    for number, event_id in enumerate(list(entries)[::655][:100]):
        payload = blob(event_id, "revision-2", 4096)
        entries[event_id] = hashlib.sha256(payload).hexdigest()
        dossiers[f"{event_id}/summary.json"] = len(payload)
        dossiers[f"{event_id}/association.json"] = 512
    for name, size in (("listing.json", 22_000), ("home.json", 5_000)):
        dossiers[name] = len(blob(name, "revision-2", size))
    legacy = {name: len(body) for name, body in id_shards(entries)}
    write_event_index(event_store, entries, set(), branches)
    objects = {path: size for path, size in event_store.sizes.items() if path not in before}
    print(f"100 event revisions (catalogue only): {summarize({**legacy, **dossiers})} before"
          f" -> {summarize({**objects, **dossiers})} after")


if __name__ == "__main__":
    main()
