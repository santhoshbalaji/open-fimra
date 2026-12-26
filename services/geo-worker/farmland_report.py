"""Count what the farmland rule would change on the public map. Read only: it publishes nothing.

The numbers use the publisher's own selection of hotspots, so they are the exact
old and new counts. The list of fires is for the operator and is not public.
"""

import argparse
import json
import os
import sys
import time
from collections import defaultdict
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from admin_assignment import admin_archive_version
from publication_area_cache import ARCHIVE_START, DAY, IST, sensor
from publication_areas import bounds, current_season
from publication_events import publishable
from publication_event_inputs import batches
from publication_farmland import VERSION, moved_hotspots
from publication_files import read_json
from publication_mask import natural_earth_mask
from publication_rights import MASK_VERSION
from pixel_footprints import FOOTPRINT_VERSION
from publication_rows import as_datetime, observations, settings, utc_text
from steady_heat import FILE as STEADY_FILE, SteadyPlaces, archive_cell_days, month_start, steady_cells

TIERS = ("sighting", "tracked", "large")
GROUPS = ("season", "month", "state", "time of day", "sensor", "last days")


@contextmanager
def snapshot(db):
    """Read as the publisher does, and never write."""
    with db.transaction():
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        db.execute("SET LOCAL TIME ZONE 'UTC'")
        db.execute("SET LOCAL work_mem = '16MB'")
        db.execute("SET LOCAL jit = off")
        yield


def season_name(day):
    year = current_season(day)
    return f"{year}-{(year + 1) % 100:02}" if day < bounds(year)[1] else f"July to October {year + 1}"


def add(totals, on_map, moves):
    totals["all_land"] += 1
    totals["old"] += on_map
    totals["new"] += on_map and not moves


def fire_rows(db, moved, scope_from):
    """Read each fire with a page once. Give the counts by size, and the moved fires."""
    tiers = {tier: dict(old=0, new=0) for tier in TIERS}
    season = {tier: dict(old=0, new=0) for tier in TIERS}
    found = []
    with db.cursor("farmland_fires") as cursor:
        cursor.itersize = 5000
        cursor.execute("""
            SELECT e.event_id, r.summary - 'frp_by_sensor' - 'pass_count_by_sensor' AS summary
            FROM fire_events e
            JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
            WHERE e.merged_into IS NULL AND r.footprint_key IS NOT NULL
              AND r.summary->>'tier' IN ('sighting', 'tracked', 'large')
        """)
        for row in cursor:
            summary, moves = row["summary"], row["event_id"] in moved.events
            if not publishable(summary):
                continue
            seen = datetime.fromisoformat(summary["last_seen"])
            for counts in (tiers, season) if seen >= scope_from else (tiers,):
                counts[summary["tier"]]["old"] += 1
                counts[summary["tier"]]["new"] += not moves
            if moves:
                found.append({"id": row["event_id"], **{key: summary.get(key) for key in (
                    "tier", "first_seen", "last_seen", "viirs_count", "state_name", "district_name")}})
    return tiers, season, sorted(found, key=lambda fire: (TIERS.index(fire["tier"]) * -1, fire["first_seen"], fire["id"]))


def moved_by_tier(db, moved):
    """Count the moved hotspots by the size of their fire."""
    tiers = defaultdict(int)
    for batch in batches(sorted((hotspot, day) for day, ids in moved.days.items() for hotspot in ids)):
        for row in db.execute("""
            SELECT coalesce(max(r.summary->>'tier'), 'no fire') AS tier
            FROM unnest(%s::bigint[], %s::date[]) AS k(id, day)
            LEFT JOIN LATERAL (
                SELECT k.id AS id, d.observed_at AS at FROM detections d
                WHERE d.id = k.id AND d.observed_at >= k.day AND d.observed_at < k.day + 1
                UNION ALL
                SELECT l.detection_id, l.observed_at FROM detection_links l
                JOIN detections d ON (d.id, d.observed_at) = (l.primary_id, l.primary_observed_at)
                WHERE d.id = k.id AND d.observed_at >= k.day AND d.observed_at < k.day + 1
            ) copies ON true
            LEFT JOIN fire_event_members m ON (m.detection_id, m.observed_at) = (copies.id, copies.at)
            LEFT JOIN fire_events e ON e.event_id = m.event_id
            LEFT JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
            GROUP BY k.id
        """, ([hotspot for hotspot, _ in batch], [day for _, day in batch])):
            tiers[row["tier"]] += 1
    return dict(sorted(tiers.items()))


def read_report(db, mask, mask_version, reference_version, *, cutoff, since=ARCHIVE_START.date(), until=None,
                steady=None, admin_source_version=None, pause=0, progress=None):
    until = until or cutoff.date() + DAY
    with snapshot(db):
        threshold, sites = settings(db)
        admin = admin_archive_version(db, admin_source_version, admin_source_version)
        steady = steady(db) if callable(steady) else steady
        moved = moved_hotspots(db, threshold, sites, mask, mask_version, reference_version, steady)
    with snapshot(db):
        first, _ = bounds(current_season(cutoff.astimezone(IST).date()))
        tiers, season_tiers, fires = fire_rows(db, moved, datetime.combine(first, datetime.min.time(), IST))
        by_tier = moved_by_tier(db, moved)
        shares = db.execute("""SELECT count(*) AS number FROM detection_crop_share
            WHERE (reference_version, footprint_version) = (%s, %s)""", (reference_version, FOOTPRINT_VERSION)).fetchone()["number"]
    groups = {name: defaultdict(lambda: dict(all_land=0, old=0, new=0)) for name in GROUPS}
    total = dict(all_land=0, old=0, new=0)
    counted = set()

    def collect(row, on_map):
        moves = on_map and row["hotspot_id"] in moved.hotspots
        if moves:
            counted.add(row["hotspot_id"])
        stamp = row["anchor_time"]
        local = stamp.astimezone(IST).date()
        keys = {
            "season": season_name(local), "month": local.isoformat()[:7], "state": row["state"] or "no state",
            "time of day": {"D": "day", "N": "night"}.get(row["day_night"], "not given"), "sensor": sensor(row["product"]),
        }
        add(total, on_map, moves)
        for name, key in keys.items():
            add(groups[name][key], on_map, moves)
        if stamp <= cutoff:
            for label, length in (("last 24 hours", 1), ("last 7 days", 7)):
                if stamp > cutoff - length * DAY:
                    add(groups["last days"][label], on_map, moves)

    day = since
    while day < until:
        began = time.monotonic()
        # A short snapshot for each day. A long one would hold back the vacuum of a live database.
        with snapshot(db):
            for _ in observations(db, as_datetime(day), as_datetime(day + DAY), threshold, sites, mask, None, admin,
                                  area_counts=collect):
                pass
        day += DAY
        if progress and day.day == 1:
            progress(f"Read the days before {day}")
        time.sleep(pause * (time.monotonic() - began))
    selected = {hotspot for stamp, ids in moved.days.items() if since <= date.fromisoformat(stamp) < until for hotspot in ids}
    return {
        "rule": VERSION, "cutoff": utc_text(cutoff), "land_reference": reference_version,
        "crop_shares": shares,
        "from": since.isoformat(), "until": until.isoformat(), "total": total,
        # Not zero only when the data changed while the report ran.
        "not_found_on_map": len(selected - counted),
        "groups": {name: dict(sorted(rows.items())) for name, rows in groups.items()},
        "moved_hotspots_by_fire": by_tier,
        "fires": {"all_time": tiers, "this_season": season_tiers},
        "moved_fires": fires,
        "days_with_moved_hotspots": len(moved.days),
    }


def text(report):
    lines = [f"Farmland rule {report['rule']}, land reference {report['land_reference']}",
             f"Data until {report['cutoff']}. Days {report['from']} to {report['until']} (not included).",
             f"Crop shares stored for this land reference: {report['crop_shares']:,}", ""]
    if not report["crop_shares"]:
        lines.extend(("WARNING: no crop share is stored, so nothing can move. Check the land reference, or run crop-share first.", ""))

    def table(title, rows):
        width = max([len(title), *map(len, rows)])
        lines.append(f"{title:<{width}}  {'all land':>11}  {'old':>9}  {'new':>9}  {'moved':>7}")
        lines.extend(f"{name:<{width}}  {row['all_land']:>11,}  {row['old']:>9,}  {row['new']:>9,}  {row['old'] - row['new']:>7,}"
                     for name, row in rows.items())
        lines.append("")

    table("Hotspots", {"total": report["total"]})
    for name, rows in report["groups"].items():
        table(name.capitalize(), rows)
    lines.append("Moved hotspots by the size of their fire")
    lines.extend(f"  {name}: {number:,}" for name, number in report["moved_hotspots_by_fire"].items())
    for label, name in (("All fires with a page", "all_time"), ("Seen this season", "this_season")):
        lines.append(label)
        lines.extend(f"  {tier}: {row['old']:,} old, {row['new']:,} new" for tier, row in report["fires"][name].items())
    large = [fire for fire in report["moved_fires"] if fire["tier"] == "large"]
    lines.extend(("", f"Large fires that would move: {len(large)}"))
    lines.extend(f"  {fire['id']}  {fire['first_seen'][:10]} to {fire['last_seen'][:10]}  {fire['viirs_count']} hotspots  "
                 f"{fire['district_name'] or '-'}, {fire['state_name'] or '-'}" for fire in large)
    if report["not_found_on_map"]:
        lines.extend(("", f"The data changed while the report ran: {report['not_found_on_map']} hotspots. Run it again."))
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="since", type=date.fromisoformat, default=ARCHIVE_START.date())
    parser.add_argument("--until", type=date.fromisoformat, help="exclusive UTC date")
    parser.add_argument("--json", action="store_true", help="print JSON with every moved fire")
    parser.add_argument("--pause", type=float, default=.5, help="rest this part of the time that each day took")
    args = parser.parse_args()
    reference = os.environ.get("FIMRA_CONTEXT_REFERENCE_VERSION")
    if not reference:
        parser.error("set FIMRA_CONTEXT_REFERENCE_VERSION")
    steady = None
    if os.environ.get("FIMRA_PUBLISH_STEADY_HEAT", "0") == "1":
        path = Path(os.environ.get("FIMRA_PUBLISH_DIR", "")) / ".publisher" / STEADY_FILE

        def steady(db):
            cells = (read_json(path)["cells"] if path.is_file()
                     else steady_cells(archive_cell_days(db, month_start(datetime.now(UTC).date()))))
            return SteadyPlaces(cells)

    def progress(message):
        print(message, file=sys.stderr, flush=True)

    with psycopg.connect(os.environ.get("FIMRA_DATABASE_URL", ""), row_factory=dict_row) as db:
        report = read_report(
            db, natural_earth_mask(Path(os.environ["FIMRA_PUBLISH_MASK"])), MASK_VERSION, reference,
            cutoff=datetime.now(UTC).replace(microsecond=0), since=args.since, until=args.until, steady=steady,
            admin_source_version=os.environ.get("FIMRA_ADMIN_SOURCE_VERSION"), pause=args.pause, progress=progress)
    print(json.dumps(report, indent=1) if args.json else text(report))


if __name__ == "__main__":
    main()
