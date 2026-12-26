"""Count the large fires by the older rule and by the public rule. Read only: it publishes nothing.

The older counts come from the fire pages of the newest public version. The new
ones come from the private list of the publisher, or from a list of its own.
"""

import argparse
import json
import os
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from publication_area_cache import IST
from publication_areas import current_season
from publication_events import LARGE_RULE, event_season_start
from publication_files import read_json
from publication_large_fires import LargeFires
from publication_mask import natural_earth_mask
from publication_months import BIGGEST
from publication_rights import MASK_VERSION
from publication_rows import settings, utc_text
from steady_heat import FILE as STEADY_FILE, SteadyPlaces

KINDS = ("old", "new", "both")


def catalogue(root):
    """Read the fires with a page, with their size in the ledger."""
    version = read_json(root / "latest.json")["version"]
    name = read_json(root / "v" / version / ".state.json")["event_catalogue"]
    refs = read_json(root / "v" / name / "events/.refs.json")
    stored = refs.get("large_rule", {})
    rows = {event: {**entry[7], "tier": stored.get(event, entry[7]["tier"])}
            for event, entry in refs["current"].items() if entry[7:] and entry[7]}
    return rows, refs.get("farmland", {})


def compare(pages, new, now, month="2025-03"):
    """Count each fire at the time when a satellite last saw it."""
    old = {event: row for event, row in pages.items() if row["tier"] == "large"}
    states = {row["state_lgd_code"]: row["state_name"] for row in pages.values() if row.get("state_lgd_code")}
    counts = {name: defaultdict(lambda: dict.fromkeys(KINDS, 0)) for name in ("period", "season", "state")}
    season_start, week = event_season_start(now, "season-large"), now - timedelta(days=7)
    change, no_page = {"this season": 0, "older": 0}, 0
    for event in old.keys() | new.keys():
        kinds = [kind for kind, held in (("old", event in old), ("new", event in new)) if held]
        if len(kinds) == 2:
            kinds.append("both")
        last = datetime.fromisoformat(new[event]["last_seen"] if event in new else old[event]["last_seen"])
        first = datetime.fromisoformat(new[event]["first_seen"] if event in new else old[event]["first_seen"])
        local = last.astimezone(IST)
        keys = [("period", "all")]
        if last >= week:
            keys.append(("period", "last 7 days"))
        year = current_season(local.date())
        keys.append(("season", f"{year}-{(year + 1) % 100:02} (from November)"))
        if local.date().isoformat()[:7] == month:
            keys.append(("period", month))
            code = new[event]["state"] if event in new else old[event].get("state_lgd_code")
            keys.append(("state", states.get(code) or (f"state {code}" if code else "no state")))
        for group, name in keys:
            for kind in kinds:
                counts[group][name][kind] += 1
        if "both" not in kinds:
            if event in pages:
                change["this season" if first >= season_start or last >= season_start else "older"] += 1
            else:
                no_page += 1
    return {**{name: dict(sorted(rows.items())) for name, rows in counts.items()},
            "pages": {"now": len(pages), "added": 0, "written again once": change, "large fires without a page": no_page}}


def text(report):
    lines = [f"Large fires by the rule {report['rule']}. Data until {report['cutoff']}.", ""]
    if report["left"]:
        lines.extend((f"WARNING: the list is not complete. Still to read: {report['left']}. The new numbers are too low.", ""))
    for title, group in (("Period", "period"), ("Season, by the last pass", "season"), (f"{report['month']} by state", "state")):
        rows = report[group]
        width = max([len(title), *map(len, rows)])
        lines.append(f"{title:<{width}}  {'old':>7}  {'new':>7}  {'both':>7}")
        lines.extend(f"{name:<{width}}  " + "  ".join(f"{row[kind]:>7,}" for kind in KINDS) for name, row in rows.items())
        lines.append("")
    pages, files = report["pages"], report["files"]
    lines.extend((
        f"Fire pages now: {pages['now']:,}. Added by the rule: {pages['added']}.",
        f"Pages written again once at the switch: {pages['written again once']['this season']:,} of this season, "
        f"{pages['written again once']['older']:,} older.",
        f"Large fires that have no page and are shown from their month: {pages['large fires without a page']:,}.",
        f"Months: {files['months']}, with at most {files['added once']:,} new files, once.",
        f"Largest list in a month: {files['largest month']:,} fires. India shows the {BIGGEST:,} biggest and each state all.",
    ))
    return "\n".join(lines)


def read_report(root, store, now, month="2025-03"):
    pages, moved = catalogue(root)
    new = {event: {"first_seen": first, "last_seen": last, "state": state}
           for event, first, last, state in store.rows("first_seen, last_seen, state", moved)}
    months = store.months(IST, moved)
    progress = store.progress()
    left = [f"{progress[key]:,} {name}" for key, name in (("days_left", "days"), ("waiting", "changed fires")) if progress[key]]
    return {
        "rule": LARGE_RULE, "cutoff": utc_text(now), "month": month,
        "left": "" if progress["ready"] else ", ".join(left) or "everything",
        **compare(pages, new, now, month),
        "files": {
            "months": len(months), "largest month": max(map(len, months.values()), default=0),
            # Of each month: the summary, the biggest fires, the counts of each state and the fires without one.
            "added once": sum(2 + len({row[1] for row in rows}) for rows in months.values()),
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, help="make a list of its own in this folder, and read the database for it")
    parser.add_argument("--rest", type=float, default=1.0, help="rest this part of the time that each day took")
    parser.add_argument("--month", default="2025-03", help="the month to count by state")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    root = Path(os.environ["FIMRA_PUBLISH_DIR"])
    store = LargeFires(args.work or root / ".publisher")
    if args.work:
        args.work.mkdir(parents=True, exist_ok=True)
        path = root / ".publisher" / STEADY_FILE
        steady = (SteadyPlaces(read_json(path)["cells"])
                  if os.environ.get("FIMRA_PUBLISH_STEADY_HEAT", "0") == "1" else None)
        with psycopg.connect(os.environ["FIMRA_DATABASE_URL"], row_factory=dict_row) as db:
            _, sites = settings(db)
            db.commit()
            store.view = natural_earth_mask(Path(os.environ["FIMRA_PUBLISH_MASK"])), MASK_VERSION, sites, steady
            while not store.fill(db, 600, rest=args.rest)["ready"]:
                pass
    elif not store.path.is_file():
        parser.error("the publisher has no list yet. Set FIMRA_PUBLISH_LARGE_RULE=prepare, or use --work")
    report = read_report(root, store, datetime.now(UTC).replace(microsecond=0), args.month)
    print(json.dumps(report, indent=1) if args.json else text(report))


if __name__ == "__main__":
    main()
