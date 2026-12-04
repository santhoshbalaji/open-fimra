"""Operator commands for the Fire Map polar pass inventory."""

import argparse
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
import json
import logging
import os
from pathlib import Path
import time

import h3
import psycopg

from fire_pass_evidence import delivery_report, refresh_deliveries
from fire_pass_inventory import inventory_lock, load_elements, poll_elements, refresh_inventory, save_elements
from fire_pass_validation import validate
from orbit_elements import BY_NAME, CATALOG_START, SATELLITES, availability, parse_gp, utc
from orbit_prediction import MODEL, local_scan, orbits

LOGGER = logging.getLogger(__name__)
WATCH_INTERVAL = 1800


def rolling_refresh(db, now):
    with inventory_lock(db) as locked:
        if not locked:
            return {"skipped": "another refresh is running"}
        inserted = poll_elements(db, now)
        start, end = now - timedelta(days=10), now + timedelta(days=2)
        result = refresh_inventory(db, start, end)
        return {"elements_added": inserted, **result, **refresh_deliveries(db, start, end, now)}


def watch():
    while True:
        try:
            with connect() as db:
                result = rolling_refresh(db, datetime.now(UTC))
                LOGGER.info("Pass inventory refreshed %s", result)
        except (OSError, ValueError, psycopg.Error) as error:
            LOGGER.error("Pass inventory refresh failed: %s", error)
        time.sleep(WATCH_INTERVAL)


def predict(db, satellites, start, end, lon, lat):
    tracks = []
    for satellite in satellites:
        elements = load_elements(db, satellite, start, end)
        scans = []
        for orbit in orbits(elements, start, end):
            scan = local_scan(orbit, lon, lat)
            if scan and scan.start < end and start < scan.end:
                scans.append({**asdict(scan), "element_epoch": orbit.element.epoch,
                              "element_digest": orbit.element.digest})
        tracks.append({"satellite": satellite.name, "instrument": satellite.instrument,
                       "availability": availability(satellite, elements, start, end),
                       "passes": sorted(scans, key=lambda scan: scan["time"])})
    return {"model": MODEL, "longitude": lon, "latitude": lat, "from": start, "to": end, "satellites": tracks}


def connect():
    return psycopg.connect(os.environ.get("FIMRA_DATABASE_URL", ""), autocommit=True, connect_timeout=5)


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("watch", help="poll GP and maintain the rolling India inventory")
    ingest = sub.add_parser("import-gp", help="import an approved historical GP CSV or JSON attachment")
    ingest.add_argument("file", type=Path)
    refresh = sub.add_parser("refresh", help="refresh the rolling inventory or recompute a historical interval")
    point = sub.add_parser("predict", help="predict local scan windows at a point or an H3 cell centre")
    site = point.add_mutually_exclusive_group(required=True)
    site.add_argument("--point", type=float, nargs=2, metavar=("LONGITUDE", "LATITUDE"))
    site.add_argument("--h3")
    validation = sub.add_parser("validate", help="report FIRMS and NOAA NODD time agreement")
    validation.add_argument("--limit-per-source", type=int, default=5000)
    delivery = sub.add_parser("validate-delivery", help="report delivery and arrival delays per feed and product")
    reconcile = sub.add_parser("refresh-delivery", help="reconcile delivery for an existing inventory interval")
    for command in (refresh, point, validation, delivery, reconcile):
        command.add_argument("--from", dest="start", type=utc, required=command is not refresh)
        command.add_argument("--to", dest="end", type=utc, required=command is not refresh)
    for command in (refresh, point):
        command.add_argument("--satellite", choices=BY_NAME, action="append")
    return parser, parser.parse_args()


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    parser, args = arguments()
    if args.command == "watch":
        watch()
        return

    if args.command != "import-gp":
        if (args.start is None) != (args.end is None):
            parser.error("Supply both --from and --to")
        if args.start is not None and (args.start < CATALOG_START or not timedelta(0) < args.end - args.start <= timedelta(days=31)):
            parser.error("Use a positive UTC interval of up to 31 days starting in 2024 or later")
    if args.command == "validate" and not 1 <= args.limit_per_source <= 20_000:
        parser.error("--limit-per-source must be between 1 and 20000")

    try:
        with connect() as db:
            if args.command == "import-gp":
                elements = parse_gp(args.file.read_text(encoding="utf-8-sig"))
                if not elements:
                    raise ValueError("No GP records in the file")
                result = {"records": len(elements), "elements_added": save_elements(db, elements, "celestrak-archive")}
            elif args.command == "validate":
                result = {"from": args.start, "to": args.end, "limit_per_source": args.limit_per_source,
                          "groups": validate(db, args.start, args.end, args.limit_per_source)}
            elif args.command == "validate-delivery":
                now = datetime.now(UTC)
                if args.end > now:
                    raise ValueError("Use a past window for delivery validation")
                result = {"from": args.start, "to": args.end, "as_of": now,
                          "feeds": delivery_report(db, args.start, args.end, now)}
            elif args.command == "refresh-delivery":
                with inventory_lock(db) as locked:
                    if not locked:
                        raise ValueError("Another inventory refresh is running")
                    result = refresh_deliveries(db, args.start, args.end, datetime.now(UTC))
            else:
                satellites = [BY_NAME[name] for name in dict.fromkeys(args.satellite)] if args.satellite else SATELLITES.values()
                if args.command == "predict":
                    if args.h3:
                        lat, lon = h3.cell_to_latlng(args.h3)
                    else:
                        lon, lat = args.point
                    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
                        raise ValueError("Point coordinates must be valid longitude and latitude")
                    result = predict(db, satellites, args.start, args.end, lon, lat)
                elif args.start is None:
                    if args.satellite:
                        raise ValueError("A satellite filter needs --from and --to")
                    result = rolling_refresh(db, datetime.now(UTC))
                else:
                    with inventory_lock(db) as locked:
                        if not locked:
                            raise ValueError("Another inventory refresh is running")
                        result = refresh_inventory(db, args.start, args.end, satellites)
                        result.update(refresh_deliveries(db, args.start, args.end, datetime.now(UTC),
                                                         [sat.name for sat in satellites]))
    except (OSError, KeyError, TypeError, ValueError, psycopg.Error) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, default=str, indent=2))


if __name__ == "__main__":
    main()
