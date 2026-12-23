"""Fetch small public feeds from other agencies into a cache that the publisher reads."""

import argparse
import fcntl
import os
import time
from datetime import UTC, datetime
from http.client import HTTPException
from pathlib import Path
from xml.etree import ElementTree

import official_alerts
import weather_forecast
from publication_files import sync, write_json
from publication_mask import natural_earth_mask

FEEDS = ("alerts", "forecast")
POLL_SECONDS = 900


def chosen_feeds(value):
    names = {name.strip() for name in (value or "").split(",") if name.strip()}
    if not names <= set(FEEDS):
        raise ValueError("Unknown outside feed")
    return names


def store(cache, name, record):
    temporary = cache / f".{name}.tmp"
    write_json(temporary, record)
    sync(temporary)
    os.replace(temporary, cache / name)
    sync(cache)


def refresh(feeds, cache, mask, now):
    """Read each feed on its own, so one that fails does not stop the other."""
    failed = 0
    for name in FEEDS:
        if name not in feeds:
            continue
        try:
            if name == "alerts":
                record = official_alerts.refresh(cache, now)
                store(cache, official_alerts.CACHE_FILE, record)
                print(f"Official alerts: {sum(bool(item['alert']) for item in record['messages'].values())} kept", flush=True)
            elif record := weather_forecast.refresh(cache, mask, now):
                store(cache, weather_forecast.CACHE_FILE, record)
                print(f"Weather forecast: {record['cycle_at']}, {len(record['tiles'])} squares", flush=True)
        except (OSError, HTTPException, ValueError, KeyError, TypeError, RuntimeError, ElementTree.ParseError) as error:
            failed += 1
            print(f"Outside feed {name} failed: {type(error).__name__}", flush=True)
    return failed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("once", "watch"))
    args = parser.parse_args()
    feeds = chosen_feeds(os.environ.get("FIMRA_OUTSIDE_FEEDS"))
    if not feeds:
        return 0
    mask = natural_earth_mask(Path(os.environ["FIMRA_PUBLISH_MASK"]))
    cache = Path(os.environ["FIMRA_OUTSIDE_CACHE"])
    cache.mkdir(parents=True, exist_ok=True)
    with (cache / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            failed = refresh(feeds, cache, mask, datetime.now(UTC))
            if args.mode == "once":
                return int(failed > 0)
            time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    raise SystemExit(main())
