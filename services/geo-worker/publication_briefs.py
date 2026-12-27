"""Publish geometry-free statistical briefs from the area cache and event catalogue."""

from bisect import bisect_left
from collections import defaultdict
from datetime import date, datetime, time
from functools import cache
from itertools import chain

from publication_area_cache import ARCHIVE_START, COMPARISON_SATELLITES, DAY, INDIA, IST, partial_day
from publication_areas import bounds, current_season
from publication_event_inputs import batches
from publication_files import digest, read_json
from publication_rows import utc_text

SCHEMA = 1
INDEX = "briefs/index.json"
PRIORITY_INDEX = "briefs/repeated-detections.json"
MIN_SEASONS = 2
EVENT_LIMIT = 3
WEEK = 7 * DAY


def week_start(day):
    return day - day.weekday() * DAY


def week_key(day):
    year, week, _ = day.isocalendar()
    return f"{year}-W{week:02d}"


def season_key(year):
    return f"season-{year}"


def season_of(day):
    year = current_season(day)
    return year if day < bounds(year)[1] else None


def midnights(start, end):
    for offset in range((end - start).days):
        yield start + offset * DAY


def complete_archive_days(archive):
    """An IST day is covered when both satellites have continuous archive receipts."""
    stops = {}
    covered = defaultdict(set)
    for satellite, first, last in chain.from_iterable(archive[day] for day in sorted(archive)):
        if satellite not in COMPARISON_SATELLITES or last <= ARCHIVE_START:
            continue
        previous = stops.get(satellite)
        start, stop = previous if previous and previous[1] >= first else (max(first, ARCHIVE_START), first)
        start, stop = start.astimezone(IST), stop.astimezone(IST)
        end = max(last.astimezone(IST), stop)
        first_day = start.date() + DAY * (start.time() != time.min)
        covered[satellite].update(midnights(max(first_day, stop.date()), end.date()))
        stops[satellite] = start, end
    return set.intersection(*(covered[satellite] for satellite in COMPARISON_SATELLITES))


def covered_span(covered, start, end):
    return end > start and all(day in covered for day in midnights(start, end))


def full_seasons(covered, today):
    first_year = current_season(ARCHIVE_START.astimezone(IST).date())
    return [year for year in range(first_year, current_season(today) + 1)
            if (span := bounds(year))[1] <= today and covered_span(covered, *span)]


def earlier_weeks(start, end, first_year):
    iso_year, iso_week, _ = start.isocalendar()
    # Thursday determines both the ISO week-year and its fire season.
    season = season_of(start + 3 * DAY)
    if season is None:
        return
    for year in range(iso_year - 1, first_year - 1, -1):
        try:
            earlier = date.fromisocalendar(year, iso_week, 1)
        except ValueError:  # An ISO year can have only 52 weeks.
            continue
        if (earlier_season := season_of(earlier + 3 * DAY)) is not None and earlier_season < season:
            yield week_key(earlier), earlier, earlier + (end - start), earlier_season


def earlier_seasons(year, start, end, complete, first_year):
    for earlier in range(year - 1, first_year - 1, -1):
        first, last = bounds(earlier)
        target = last if complete else first + (end - start)
        if target <= last:
            yield season_key(earlier), first, target, earlier


def periods(today):
    archive_day = ARCHIVE_START.astimezone(IST).date()
    current = current_season(today)
    first_year = min(current_season(archive_day), current)
    last_week = week_start(today)
    first_week = min(week_start(archive_day), last_week)
    for offset in range((last_week - first_week) // WEEK + 1):
        start = first_week + offset * WEEK
        end = start + WEEK
        complete_end = min(today, end)
        previous_start = start - WEEK
        previous = (week_key(previous_start), previous_start, complete_end - WEEK, None)
        earlier = earlier_weeks(start, complete_end, archive_day.isocalendar().year)
        yield week_key(start), start, end, (previous, *earlier)
    for year in range(first_year, current + 1):
        start, end = bounds(year)
        earlier = earlier_seasons(year, start, min(today, end), today >= end, first_year)
        yield season_key(year), start, end, tuple(earlier)


def period_details(start, end, today, covered, references):
    complete_end = min(today, end)
    days = sum(day in covered for day in midnights(start, complete_end))
    total = (complete_end - start).days
    return {
        "start": start.isoformat(), "end_exclusive": end.isoformat(),
        "completed_end_exclusive": complete_end.isoformat(),
        "in_progress": today < end, "completed_days": total, "covered_days": days,
        "references": [{
            "period": key, "start": a.isoformat(), "end_exclusive": b.isoformat(), "season": year,
            "covered_days": sum(day in covered for day in midnights(a, b)),
        } for key, a, b, year in references if (
            year is None and total and b > a and datetime.combine(a, time.min, IST) >= ARCHIVE_START
            or year is not None and days and days == total and covered_span(covered, a, b)
        )],
    }


def daily_counts(db, start, end):
    return {area: (detections, days, comparable, comparable_days)
            for area, detections, days, comparable, comparable_days in db.execute("""
        SELECT area, sum(eligible), sum(eligible > 0), sum(paired), sum(paired > 0)
        FROM (
            SELECT area, local_day, sum(eligible) AS eligible, sum(eligible * comparable) AS paired
            FROM daily WHERE utc_day >= ? AND utc_day < ? AND local_day >= ? AND local_day < ? AND eligible > 0
            GROUP BY area, local_day
        ) GROUP BY area
    """, ((start - DAY).isoformat(), end.isoformat(), start.isoformat(), end.isoformat()))}


def current_counts(db, cutoff):
    result = defaultdict(int)
    for _, area, _, _, _, eligible, *_ in partial_day(db, cutoff):
        if eligible:
            result[area] += eligible
    return result


def changed_days(db):
    return {date.fromisoformat(day) for (day,) in db.execute("SELECT DISTINCT local_day FROM dirty")}


def event_areas(row):
    yield INDIA
    if row["state_lgd_code"] is not None:
        yield f'state/{row["state_lgd_code"]}'
    if row["district_lgd_code"] is not None:
        yield f'district/{row["district_lgd_code"]}'


def read_events(db, root, catalogue, prior):
    # Use the exact revisions served by the catalogue, including deferred
    # revisions. Only new or changed catalogue entries need a database read.
    if not catalogue:
        return {}
    if prior.get("catalogue") == catalogue:
        return prior["event_facts"]
    root = root / "v"
    current = read_json(root / catalogue / "events/.refs.json")["current"]
    previous = prior.get("catalogue")
    path = root / previous / "events/.refs.json" if previous else None
    before = read_json(path)["current"] if path and path.is_file() else {}
    unchanged, sequences = set(), []
    for event_id, entry in current.items():
        if event_id in before and entry[0] == before[event_id][0]:
            unchanged.add(event_id)
        else:
            sequences.append(entry[0])
    facts = {event_id: row for event_id, row in prior.get("event_facts", {}).items() if event_id in unchanged}
    for batch in batches(sequences):
        for row in db.execute("""
            SELECT event_id AS id, summary->>'last_seen' AS last_seen,
                   (summary->>'tree_cover_count')::integer AS tree_cover_count,
                   summary->'state_lgd_code' AS state_lgd_code,
                   summary->'district_lgd_code' AS district_lgd_code
            FROM fire_event_revisions
            WHERE sequence = ANY(%s) AND summary->>'tier' = 'large'
        """, (batch,)):
            facts[row["id"]] = row
    return facts


def largest_events(facts, cutoff):
    result = defaultdict(lambda: defaultdict(list))
    for row in sorted(facts.values(), key=lambda row: (-row["tree_cover_count"], row["id"])):
        stamp = datetime.fromisoformat(row["last_seen"])
        if not ARCHIVE_START <= stamp <= cutoff:
            continue
        day = stamp.astimezone(IST).date()
        season = season_of(day)
        keys = [week_key(day)] + ([season_key(season)] if season is not None else [])
        event = {key: row[key] for key in ("id", "tree_cover_count")}
        event["last_observed_day"] = day.isoformat()
        for key in keys:
            for area in event_areas(row):
                items = result[key][area]
                if len(items) < EVENT_LIMIT:
                    items.append(event)
    return result


def group_areas(places):
    return {area: (place["lgd_code"] if area.startswith("state/") else place.get("state_lgd_code"))
            for area, place in places.items()}


def period_counts(totals, current, references, previous_week, events, groups):
    areas = set(totals) | set(current) | set(events) | {INDIA}
    areas.update(area for reference in references.values() for area in reference)
    states = defaultdict(dict)
    for area in sorted(areas & groups.keys()):
        raw, days, paired, paired_days = totals.get(area, (0, 0, 0, 0))
        part = current.get(area, 0)
        comparisons = {}
        for key, rows in references.items():
            values = rows.get(area, (0, 0, 0, 0))
            comparisons[key] = list(values[:2] if key == previous_week else values[2:])
        states[groups[area]][area] = {
            "detections": raw + part, "observed_days": days + bool(part),
            "comparable": [paired, paired_days],
            "references": comparisons,
            **({"completed": [raw, days]} if previous_week else {}),
            "largest_events": events.get(area, []),
        }
    return states


def write_briefs(output, root, db, area_cache, prior, places, cutoff, covered, catalogue, large_fires=None):
    if prior.get("schema_version") != SCHEMA:
        prior = {}
    today = cutoff.astimezone(IST).date()
    dirty = sorted(changed_days(area_cache))
    current = dict(sorted(current_counts(area_cache, cutoff).items()))
    # The private list of large fires replaces the read of the catalogue, and is not copied into each version.
    facts = read_events(db, root, catalogue, prior) if large_fires is None else large_fires
    events = largest_events(facts, cutoff)
    groups = group_areas(places)
    place_key = digest(groups)
    previous_files = defaultdict(list)
    for name in output.previous_files:
        if name.startswith("briefs/") and name not in (INDEX, PRIORITY_INDEX):
            previous_files[name.split("/")[-1].removesuffix(".json").split("-state-")[0]].append(name)

    counts = cache(lambda start, end: daily_counts(area_cache, start, end))
    keys, period_paths = {}, {}
    for key, start, end, references in periods(today):
        name = f"briefs/{key}.json"
        details = period_details(start, end, today, covered, references)
        details["events_published"] = bool(catalogue)
        partial = current if details["in_progress"] else {}
        top = events.get(key, {})
        keys[key] = digest([details, partial, top])
        complete_end = min(today, end)
        references = {row["period"]: (date.fromisoformat(row["start"]), date.fromisoformat(row["end_exclusive"]))
                      for row in details["references"]}
        previous_week = next((row["period"] for row in details["references"] if row["season"] is None), None)
        touched = any((i := bisect_left(dirty, a)) < len(dirty) and dirty[i] < b
                      for a, b in ((start, complete_end), *references.values()))
        if (name in output.previous_files and prior.get("places") == place_key
                and prior.get("periods", {}).get(key) == keys[key] and not touched):
            for old in previous_files[key]:
                output.reuse(old)
        else:
            areas = period_counts(counts(start, complete_end), partial,
                                  {key: counts(*span) for key, span in references.items()}, previous_week, top, groups)
            states = {}
            for code, rows in areas.items():
                if code is not None:
                    shard = f"briefs/{key}-state-{code}.json"
                    output.put(shard, 60_000, {"areas": rows})
                    states[code] = output.files[shard]["path"]
            output.put(name, 8_000, {**details, "india": areas[None][INDIA], "states": states})
        period_paths[key] = output.files[name]["path"]

    output.put(INDEX, 40_000, {
        "schema_version": SCHEMA, "archive_start_utc": utc_text(ARCHIVE_START),
        "comparison_satellites": list(COMPARISON_SATELLITES), "current_week": week_key(today),
        "latest_season": season_key(current_season(today)), "periods": period_paths,
        "repeated_detections": output.files.get(PRIORITY_INDEX, {}).get("path"),
    })
    return {"schema_version": SCHEMA, "places": place_key, "periods": keys,
            **({"catalogue": catalogue, "event_facts": facts} if large_fires is None else {"catalogue": None})}
