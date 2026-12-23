"""Build the static area, season and search files from allowlisted counts."""

import gzip
import hashlib
import re
import unicodedata
from collections import defaultdict
from datetime import date, datetime

from publication_area_cache import (
    ARCHIVE_START, COMPARISON_SATELLITES, DAY, INDIA, IST, add_metrics, comparable_viirs,
    empty_metrics, load_history, partial_day, rolling,
)
from publication_files import read_json, sha256
from publication_objects import snapshot_file
from publication_rows import compact, utc_text

AREA_SCHEMA = 1
SEASON_START_MONTH = 11
SEASON_END_MONTH = 7  # Exclusive, in the following year.
PERIODS = ("last_24h", "last_7d", "season_to_date")
BIN_COLUMNS = ["map_detections", "all_land_detections", "viirs_map_detections"]
STATE_DIRECTORY = "areas/states.json"
SEASON_LAYOUT = 2  # A new number rewrites the files of past seasons once.


def current_season(day):
    return day.year - (day.month < SEASON_START_MONTH)


def seasons(today):
    return range(current_season(ARCHIVE_START.astimezone(IST).date()), current_season(today) + 1)


def bounds(year):
    return date(year, SEASON_START_MONTH, 1), date(year + 1, SEASON_END_MONTH, 1)


def normalized(value):
    latin = unicodedata.normalize("NFKD", value.casefold())
    return re.findall("[a-z0-9]+", latin.encode("ascii", "ignore").decode())


def place_registry(db, admin_version):
    places = {INDIA: {"name": "India"}}
    if not admin_version:
        return places
    # Older database installations can still publish until the updated grants are applied.
    camera = db.execute("""
        SELECT has_function_privilege(to_regprocedure('ref_admin.place_camera(text,text,integer)'), 'EXECUTE')
            AS enabled
    """).fetchone()["enabled"]
    camera_column = ", ref_admin.place_camera(source_version, level, lgd_code) AS map_bounds" if camera else ""
    rows = db.execute(f"""
        SELECT level, lgd_code, name, state_lgd_code{camera_column}
        FROM ref_admin.units WHERE source_version = %s
        ORDER BY level DESC, lgd_code
    """, (admin_version,))
    for row in rows:
        level, name, code = row["level"], row["name"], str(row["lgd_code"])
        parent = f'state/{row["state_lgd_code"]}' if level == "district" else None
        slug = f'{"-".join(normalized(name)) or level}-{code}'
        base = places[parent]["url"] if parent else "/places"
        places[f"{level}/{code}"] = {
            "name": name, "name_hi": None, "lgd_code": code, "slug": slug, "url": f"{base}/{slug}",
            **({"state_lgd_code": places[parent]["lgd_code"], "state_name": places[parent]["name"]} if parent else {}),
        }
        if row.get("map_bounds"):
            places[f"{level}/{code}"]["map_bounds"] = row["map_bounds"]
    return places


def search_shards(places):
    shards = defaultdict(list)
    for place in places.values():
        if "lgd_code" in place:
            prefixes = {word[:2] for word in normalized(place["name"]) if len(word) >= 2}
            prefixes.add(place["lgd_code"][:2])
            for prefix in sorted(prefixes):
                shards[prefix].append(place)
    return dict(sorted(shards.items()))


def shard_parts(members):
    value = {"places": members}
    if len(gzip.compress((compact(value) + "\n").encode(), compresslevel=5, mtime=0)) <= 20_000:
        yield value
    elif len(members) > 1:
        half = len(members) // 2
        yield from shard_parts(members[:half])
        yield from shard_parts(members[half:])
    else:
        raise ValueError("Place search entry exceeds the compressed shard budget")


def coverage_gaps(feeds):
    gaps = []
    for feed in feeds["feeds"]:
        for gap in feed["known_gaps"]:
            identity = {"source": feed["source"], "product": feed["product"], "reason": gap["reason"]}
            if gap["reason"] == "unresolved_archive_windows":
                gaps.extend({**identity, "from": first, "to": last} for first, last in gap["intervals"])
            else:
                gaps.append({**identity, "since": gap["since"]})
    return gaps


def touched_dates(gap, today):
    first = datetime.fromisoformat(gap.get("from") or gap["since"]).astimezone(IST).date()
    if "to" not in gap:
        return first, today + DAY
    # Archive windows are half-open UTC intervals. A UTC window commonly
    # overlaps two IST dates, including a portion of the second date.
    last = (datetime.fromisoformat(gap["to"]) - datetime.resolution).astimezone(IST).date()
    return first, last + DAY


def date_ranges(days):
    ranges = []
    for day in days:
        if ranges and ranges[-1][1] == day:
            ranges[-1][1] += DAY
        else:
            ranges.append([day, day + DAY])
    return [[start.isoformat(), end.isoformat()] for start, end in ranges]


def year_metadata(year, today, gaps):
    start, end = bounds(year)
    archive_day = ARCHIVE_START.astimezone(IST).date()
    completed_end = min(today, end)
    reasons = []
    if start <= archive_day:
        reasons.append("archive_starts_during_season")
    if today < end:
        reasons.append("season_in_progress")
    overlapping = [gap for gap in gaps
                   if (span := touched_dates(gap, today))[0] < end and span[1] > start]
    if overlapping:
        reasons.append("known_source_gaps")

    previous_start, previous_end = bounds(year - 1)
    limit = min((completed_end - start).days, (previous_end - previous_start).days)
    unavailable = [touched_dates(gap, today) for gap in gaps
                   if gap["reason"] == "unresolved_archive_windows" and comparable_viirs(gap["product"])]
    # Compare the same completed IST day offsets in both seasons. A known
    # archive gap in either season removes that offset from both.
    pairs = []
    for offset in range(limit):
        dates = (start + offset * DAY, previous_start + offset * DAY)
        if dates[1] > archive_day and not any(a <= d < b for d in dates for a, b in unavailable):
            pairs.append(tuple(day.isoformat() for day in dates))
    return {
        "start_year": year, "start": start.isoformat(), "end_exclusive": end.isoformat(),
        "archive_start_utc": utc_text(ARCHIVE_START), "complete_days_end_exclusive": completed_end.isoformat(),
        "in_progress_day": today.isoformat() if start <= today < end else None,
        "partial": bool(reasons), "partial_reasons": reasons, "known_source_gaps": overlapping,
        "comparison": {
            "satellites": list(COMPARISON_SATELLITES), "previous_start_year": year - 1 if pairs else None,
            "matched_days": len(pairs),
            "current_ranges": date_ranges(date.fromisoformat(current) for current, _ in pairs),
            "previous_ranges": date_ranges(date.fromisoformat(previous) for _, previous in pairs),
        },
    }, pairs


def by_area(rows):
    result = defaultdict(list)
    for day, area, *metrics in rows:
        result[area].append((day, *metrics))
    return {area: sorted(rows) for area, rows in result.items()}


def period(rows):
    families = defaultdict(empty_metrics)
    observed_days = set()
    for day, family, _, all_land, eligible, *frp in rows:
        add_metrics(families[family], all_land, eligible, *frp)
        if eligible:
            observed_days.add(day)
    return {
        "map_detections": sum(stats[1] for stats in families.values()),
        "all_land_detections": sum(stats[0] for stats in families.values()),
        "observed_fire_days": len(observed_days),
        "frp_by_sensor_family": {
            family: {"observations": eligible, "with_frp": count, "min_mw": minimum, "max_mw": maximum}
            for family, (_, eligible, count, minimum, maximum) in sorted(families.items()) if eligible
        },
    }


def day_bins(rows):
    counts = defaultdict(lambda: [0, 0, 0])
    cohort = defaultdict(int)
    for day, family, comparable, all_land, eligible, *_ in rows:
        counts[day][0] += eligible
        counts[day][1] += all_land
        if family == "viirs":
            counts[day][2] += eligible
        if comparable:
            cohort[day] += eligible
    return counts, cohort


def season_bins(year, today, days, cohort, pairs, current):
    start, end = bounds(year)
    archive_day = ARCHIVE_START.astimezone(IST).date()
    months = {}
    weeks = {}
    day = start
    while day < end:
        month = day.isoformat()[:7]
        months.setdefault(month, None)
        if archive_day <= day <= today:
            if months[month] is None:
                months[month] = [0, 0, 0]
            week = str((day - start).days // 7)
            for totals in (months[month], weeks.setdefault(week, [0, 0, 0])):
                for index, value in enumerate(days.get(day.isoformat(), ())):
                    totals[index] += value
        day += DAY
    # One count for each week of the season, from the satellites that every
    # season has. A week that the archive holds only in part has no count.
    comparable = []
    for first in range(0, (min(end, today + DAY) - start).days, 7):
        dates = [start + (first + offset) * DAY for offset in range(7)]
        comparable.append(sum(cohort.get(day.isoformat(), 0) for day in dates if day < end)
                          if dates[0] > archive_day else None)
    return {
        "monthly": [[month, values] for month, values in months.items()],
        **({"weekly": [[int(week), values] for week, values in weeks.items()]} if current else {}),
        "weekly_comparable": comparable,
        "comparison": {
            "viirs_map_detections": sum(cohort.get(a, 0) for a, _ in pairs),
            "previous_viirs_map_detections": sum(cohort.get(b, 0) for _, b in pairs),
        } if pairs else None,
    }


def fingerprint(value):
    return hashlib.sha256(compact(value).encode()).hexdigest()


def summary_path(area):
    return f"areas/{area}/summary.json"


def season_path(area, year):
    if area == INDIA:
        return f"seasons/{year}/summary.json"
    return f"areas/{area}/seasons/{year}.json"


class AreaFiles:
    def __init__(self, store, previous_path, previous_files):
        self.store = store
        self.previous_path = previous_path
        self.previous_files = previous_files
        self.files = {}

    def previous(self, name):
        return snapshot_file(self.previous_path, self.previous_files, name)

    def reuse(self, name):
        prior = self.previous_files[name]
        self.files[name] = prior if "path" in prior else self.store.add(
            name, prior, lambda target: target.hardlink_to(self.previous(name)))

    def put(self, name, limit, value=None):
        if value is None:
            self.reuse(name)
            return
        payload = (compact(value) + "\n").encode()
        info = {"bytes": len(payload), "sha256": hashlib.sha256(payload).hexdigest()}
        if info["sha256"] == self.previous_files.get(name, {}).get("sha256"):
            self.reuse(name)
            return
        if limit is not None and len(gzip.compress(payload, compresslevel=5, mtime=0)) > limit:
            raise ValueError(f"Compressed publication budget exceeded for {name}")
        self.files[name] = self.store.add(name, info, lambda target: target.write_bytes(payload))

    def move(self, name, path):
        info = {"bytes": path.stat().st_size, "sha256": sha256(path)}
        self.files[name] = self.store.add(name, info, path.rename)

    def indexes(self, national):
        direct = {}
        groups = defaultdict(dict)
        for name, info in self.files.items():
            parts = name.split("/")
            if name in national or name.endswith("/districts.json"):
                direct[name] = info["path"]
            elif parts[0] != "areas":
                continue
            elif parts[:3] == ["areas", "recurrence", "district"]:
                groups["recurrence-" + parts[3].removesuffix(".json")[:2]][name] = info["path"]
            elif parts[1] == "district":
                groups["district-" + parts[2][:2]][name] = info["path"]
            elif parts[1] in ("state", "search"):
                groups[parts[1]][name] = info["path"]
        indexes = {}
        for group, paths in groups.items():
            name = f"areas/files/{group}.json"
            self.put(name, 60_000, dict(sorted(paths.items())))
            indexes[group] = self.files[name]["path"]
        return {"objects": direct, "file_indexes": indexes}


def write_areas(output, prior, cache, places, cutoff, feeds):
    previous_files = output.previous_files
    today = cutoff.astimezone(IST).date()
    current = current_season(today)
    start, end = bounds(current)
    gaps = coverage_gaps(feeds)
    metadata = {str(year): year_metadata(year, today, gaps) for year in seasons(today)}
    partial = by_area(partial_day(cache, cutoff))
    live_periods = [by_area(rolling(cache, cutoff, duration)) for duration in (DAY, 7 * DAY)]
    rollups = {area: [period(rows.get(area, ())) for rows in live_periods] for area in places}
    rolling_keys = {area: fingerprint(values) for area, values in rollups.items()}
    partial_keys = {area: fingerprint(values) for area, values in partial.items()}
    dirty = defaultdict(set)
    for area, day in cache.execute("SELECT area, local_day FROM dirty"):
        dirty[area].add(day)
    if prior and prior["today"] != today.isoformat():
        first, last = sorted((prior["today"], today.isoformat()))
        for area, day in cache.execute("""
            SELECT DISTINCT area, local_day FROM daily WHERE local_day >= ? AND local_day < ?
        """, (first, last)):
            dirty[area].add(day)
    prior_partial = prior.get("partial", {})
    for area in partial_keys.keys() | prior_partial.keys():
        if partial_keys.get(area) != prior_partial.get(area):
            dirty[area].update((today.isoformat(), prior["today"] if prior else today.isoformat()))

    # Period labels live in the shared index so zero-activity summaries can
    # keep their file contents as the clock advances.
    place_keys = {area: fingerprint(place) for area, place in places.items()}
    directory_changed = place_keys != prior.get("places")
    season_keys = {}
    comparison_dates = {}
    comparison_changes = {}
    old_comparisons = prior.get("comparison_dates", {})
    for year, (details, _) in metadata.items():
        when = min(today, date.fromisoformat(details["end_exclusive"]))
        is_current = int(year) == current
        week = (when - date.fromisoformat(details["start"])).days // 7 if is_current else None
        season_keys[year] = [SEASON_LAYOUT, is_current, when.isoformat()[:7], week, bool(details["comparison"]["matched_days"])]
        pairs = metadata[year][1]
        comparison_dates[year] = pairs
        changed = {day for pair in set(pairs).symmetric_difference(map(tuple, old_comparisons.get(year, ())))
                   for day in pair}
        comparison_changes[year] = {area for (area,) in cache.execute(
            "SELECT DISTINCT area FROM daily WHERE comparable = 1 AND eligible > 0 "
            "AND local_day IN (SELECT value FROM json_each(?))", (compact(sorted(changed)),)
        )} if changed else set()
    previous_totals = prior.get("season_counts", {})
    season_counts = {}
    summaries = {}
    for area, place in places.items():
        new_place = place_keys[area] != prior.get("places", {}).get(area)
        dates = dirty[area]
        summary_dirty = (new_place or prior.get("current") != current
                         or rolling_keys[area] != prior.get("rolling", {}).get(area)
                         or any(start.isoformat() <= day < end.isoformat() for day in dates))
        dirty_years = set()
        for year, (details, pairs) in metadata.items():
            path = season_path(area, year)
            if (path not in previous_files or season_keys[year] != prior.get("seasons", {}).get(year)
                    or area in comparison_changes[year]
                    or any(details["start"] <= day < details["end_exclusive"] for day in dates)
                    or dates and any(a in dates or b in dates for a, b in pairs)):
                dirty_years.add(year)
        if summary_dirty or dirty_years:
            rows = [tuple(row[:1]) + tuple(row[2:]) for row in
                    load_history(cache, area, bounds(min(seasons(today)))[0], today)]
            rows.extend(partial.get(area, ()))
            days, cohort = day_bins(rows)
        if summary_dirty:
            season_rows = [row for row in rows if start.isoformat() <= row[0] < end.isoformat()]
            counts = dict(zip(PERIODS, [*rollups[area], period(season_rows)]))
            summaries[area] = {
                "area": area, "place": place, "season_start_year": current, "periods": counts,
                "daily": [[day, days[day]] for day in sorted(days) if start.isoformat() <= day < end.isoformat()],
            }
            season_counts[area] = counts["season_to_date"]["map_detections"]
        else:
            season_counts[area] = previous_totals[area]
        for year, (details, pairs) in metadata.items():
            path = season_path(area, year)
            value = None
            if year in dirty_years or area == INDIA:
                # National coverage can change without changing aggregate data.
                if year not in dirty_years:
                    value = read_json(output.previous(path))
                else:
                    value = {"area": area, "start_year": int(year),
                             **season_bins(int(year), today, days, cohort, pairs, int(year) == current)}
                if area == INDIA:
                    value.update(coverage=details, area_season_template="areas/{kind}/{lgd}/seasons/{start_year}.json")
            output.put(path, 24_000 if area == INDIA else 20_000, value)

    children = defaultdict(list)
    for area, place in places.items():
        if area.startswith("state/"):
            children[INDIA].append(area)
        elif area.startswith("district/"):
            children[f'state/{place["state_lgd_code"]}'].append(area)
    parents = {area for area in places if not area.startswith("district/")
               and (directory_changed or any(child in summaries for child in children[area]))}
    district_areas = [area for area in places if area.startswith("district/")]
    if any(area in summaries for area in district_areas) or STATE_DIRECTORY not in previous_files:
        parents.add(INDIA)

    def rank(areas, index, name, limit):
        counts = ((season_counts[area] if name == "season_to_date"
                   else rollups[area][index]["map_detections"], area) for area in areas)
        return sorted((-count, area) for count, area in counts if count)[:limit]

    for area in places:
        value = summaries.get(area)
        if area in parents and value is None:
            value = read_json(output.previous(summary_path(area)))
        if value is not None and not area.startswith("district/"):
            value["top_areas"] = {
                name: [[places[child]["lgd_code"], -count] for count, child in rank(children[area], index, name, 10)]
                for index, name in enumerate(PERIODS)
            }
            if area == INDIA:
                value["top_districts"] = {
                    name: [[places[child], -count] for count, child in rank(district_areas, index, name, 5)]
                    for index, name in enumerate(PERIODS)
                }
        output.put(summary_path(area), 15_000, value)

    states = [place for area, place in places.items() if area.startswith("state/")]
    output.put(STATE_DIRECTORY, 12_000, {
        "schema_version": AREA_SCHEMA, "as_of": utc_text(cutoff), "periods": PERIODS,
        "rows": [[places[area], *[counts["map_detections"] for counts in rollups[area]], season_counts[area]]
                 for area in children[INDIA]],
    })
    search_files = {}
    if directory_changed:
        for prefix, members in search_shards(places).items():
            parts = list(shard_parts(members))
            paths = [f"areas/search/{prefix}.json"] if len(parts) == 1 else [
                f"areas/search/{prefix}-{index}.json" for index in range(1, len(parts) + 1)]
            for path, value in zip(paths, parts):
                output.put(path, 20_000, value)
            search_files[prefix] = paths
    else:
        search_files = prior["search"]
        for paths in search_files.values():
            for path in paths:
                output.put(path, 20_000)
    for place in states:
        code = place["lgd_code"]
        members = [places[area] for area in children[f"state/{code}"]]
        output.put(f"areas/state/{code}/districts.json", 12_000, {"places": members} if directory_changed else None)

    visible_start = max(start, ARCHIVE_START.astimezone(IST).date())
    national = {year: season_path(INDIA, year) for year in metadata}
    output.put("areas/index.json", 15_000, {
        "schema_version": AREA_SCHEMA, "as_of": utc_text(cutoff), "timezone": IST.key,
        "current_season": current, "archive_starts_at": utc_text(ARCHIVE_START),
        "season_series_start": visible_start.isoformat(), "season_series_end_exclusive": min(today + DAY, end).isoformat(),
        "bin_columns": BIN_COLUMNS, "india": summary_path(INDIA), "states": states,
        "state_summary_template": "areas/state/{lgd}/summary.json",
        "district_summary_template": "areas/district/{lgd}/summary.json",
        "district_registry_template": "areas/state/{lgd}/districts.json",
        "search": search_files,
        "seasons": national,
        "rights": "rights.json",
        **output.indexes({summary_path(INDIA), *national.values()}),
    })
    return {
        "today": today.isoformat(), "current": current, "places": place_keys, "seasons": season_keys,
        "rolling": rolling_keys, "partial": partial_keys, "season_counts": season_counts,
        "comparison_dates": comparison_dates, "search": search_files,
    }
