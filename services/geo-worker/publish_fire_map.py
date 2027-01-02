"""Build and atomically publish versioned Fire Map datasets."""

import argparse
import fcntl
import gzip
import os
import re
import shutil
import sqlite3
import tempfile
import time
from contextlib import ExitStack, contextmanager
from datetime import UTC, date, datetime, timedelta
from functools import partial
from pathlib import Path

import psycopg
import pyarrow as pa
from psycopg.rows import dict_row

import official_alerts
import publication_farmland
import publication_forest
import weather_forecast
from admin_assignment import admin_archive_version
from fire_weather_outlook import CPC_ID, source_id
from publication_area_cache import ARCHIVE_START, IST, refreshed_cache
from publication_areas import AREA_SCHEMA, STATE_DIRECTORY, AreaFiles, place_registry, write_areas
from publication_briefs import (
    INDEX as BRIEFS_INDEX, SCHEMA as BRIEFS_SCHEMA, complete_archive_days, full_seasons, write_briefs,
)
from publication_crops import DEFAULT_EVENT, DEFAULT_PER_CYCLE, DEFAULT_TOTAL, crop_publication, prune_crop_pool
from publication_event_inputs import oldest_writer
from publication_events import DEFAULT_EVENTS_PER_CYCLE, DEFAULT_EVENT_SCOPE, LARGE_RULE, build_events, expired_event_objects
from publication_feed import build_feed, promote_feed, retained_feed
from publication_files import digest, read_json, sha256, sync, sync_tree, write_json
from publication_fire_groups import FIRE_GROUPS, SCHEMA as FIRE_GROUPS_SCHEMA, fire_groups
from publication_ground_reports import ground_reports
from publication_map_links import HOTSPOT_EVENTS, hotspot_events, large_events
from publication_history import History, INDEX as HISTORY_INDEX
from publication_large_fires import LargeFires
from publication_formats import (
    FILES,
    FINE_RESOLUTIONS,
    MAP_RESOLUTIONS,
    changed_points,
    daily,
    has_activity,
    has_fine_cells,
    map_cells,
    map_layers,
    monthly,
)
from publication_objects import ObjectStore, Retirement, snapshot_file
from publication_mask import natural_earth_mask
from publication_months import DOWNLOADS_AGAIN, INDEX as MONTHS_INDEX, Months, bounds as month_bounds
from publication_ogc import DEFAULT_URL as OGC_URL, LAYOUT as OGC_LAYOUT, promote_ogc, prune_bundles, publication_url, write_ogc
from publication_outlook import INDEX as OUTLOOK_INDEX, outlook_at, write_outlook
from publication_parks import INDEX as PARKS_INDEX, Parks
from publication_rights import GFS_SOURCE, MASK_VERSION, download_readme, rights
from publication_recurrence import (
    INDEX as RECURRENCE_INDEX, SCHEMA as RECURRENCE_SCHEMA, TILES as RECURRENCE_TILES, archive_days, recurrence_inputs,
    season_coverage, stationary_roots, write_recurrence,
)
from publication_rows import (
    POINT_SOURCES, SOURCES,
    as_datetime,
    compact,
    freshness,
    observations,
    settings,
    utc_text,
)
from publication_steps import StepTimes
from publication_warm import site_origin, warm
from steady_heat import steady_places

# Bump for incompatible cached formats or changes to observation selection.
SCHEMA_VERSION = 4
DAY = timedelta(days=1)
AGENCY_POINTS = "agency-observations.ndjson.gz"
# A private mark next to a day's files. The month's README then names the farmland rule.
FARMLAND_MARK = ".farmland"
# A private note of the last day in a month's files.
LAST_DAY = "last-day.json"
MAP_FILES = ("hotspots-24h.geojson", "hotspots-7d.fgb", *(f"h3-r{n}.json" for n in MAP_RESOLUTIONS))
FINE_MAP_FILES = tuple(f"h3-r{n}.json" for n in FINE_RESOLUTIONS)
MAP_POINT_FIELDS = 2
# Leave this many seconds free before the next update.
MONTHS_MARGIN = 60
VERSION = re.compile(r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{20}")


@contextmanager
def publisher_lock(root):
    root.mkdir(parents=True, exist_ok=True)
    with (root / ".publisher.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def version_time(version):
    return datetime.strptime(version.split("-")[0], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)


def month_before(day, count):
    ordinal = day.year * 12 + day.month - 1 - count
    year, month = divmod(ordinal, 12)
    return day.replace(year=year, month=month + 1, day=1)


def dates(start, end):
    return (start + timedelta(days=offset) for offset in range((end - start).days))


def inventory(path, names):
    return {name: {"sha256": sha256(path / name), "bytes": (path / name).stat().st_size} for name in names}


def artifact(path, build):
    if not path.exists():
        if not path.parent.exists():
            path.parent.mkdir()
            sync(path.parent.parent)
        with tempfile.TemporaryDirectory(prefix=".tmp-", dir=path.parent) as temp:
            stage = Path(temp) / "artifact"
            stage.mkdir()
            build(stage)
            write_json(stage / "files.json", inventory(stage, FILES))
            sync_tree(stage)
            stage.rename(path)
            sync(path.parent)
    return path


def add_downloads(store, path, relative, files):
    for name, info in read_json(path / "files.json").items():
        logical = f"{relative}/{name}"
        files[logical] = store.add(logical, info, lambda target: target.hardlink_to(path / name))


def build_day(path, db, start, threshold, sites, mask, admin_version, farmland):
    sentinel_years = set()
    daily(path, observations(db, start, start + DAY, threshold, sites, mask, sentinel_years, admin_version,
                             moved=farmland.hotspots))
    write_json(path / "sentinel-years.json", sorted(sentinel_years))
    changed = start.date().isoformat() in farmland.days
    if changed:
        (path / FARMLAND_MARK).touch()
    (path / "README.txt").write_text(download_readme(sentinel_years, admin_version, changed), encoding="utf-8")


def first_observation_day(db, start, end):
    first = db.execute("""
        SELECT observed_at::date AS day FROM detections
        WHERE observed_at >= %s AND observed_at < %s AND workspace_id IS NULL AND source = ANY(%s)
        ORDER BY observed_at LIMIT 1
    """, (as_datetime(start), as_datetime(end), list(POINT_SOURCES))).fetchone()
    return first["day"] if first else end


def day_inputs(db, start, end, policy, admin_version, farmland=publication_farmland.NOTHING):
    revisions = db.execute("""
        SELECT day, array_agg(relation || ':' || revision::text ORDER BY relation) AS tokens
        FROM fire_map_publish_days WHERE day >= %s AND day < %s GROUP BY day
    """, (start, end)).fetchall()
    tokens = {row["day"]: row["tokens"] for row in revisions}
    admin_revisions = {}
    if admin_version:
        admin_revisions = {row["day"]: row["revision"] for row in db.execute("""
            SELECT day, assignment_revision::text AS revision
            FROM fire_map_admin_days WHERE source_version = %s AND day >= %s AND day < %s
        """, (admin_version, start, end))}
    first_day = first_observation_day(db, start, end)
    # Only a day with hotspots that the farmland rule moves gets another key.
    moved = {stamp: [[publication_farmland.VERSION, ids]] for stamp, ids in farmland.days.items()}
    return {day: digest([policy, tokens.get(day), admin_revisions.get(day), *moved.get(day.isoformat(), ())])
            for day in dates(first_day, end)}


def day_builds(db, root, inputs, threshold, sites, mask, admin_version, farmland):
    builds = {}
    for day, key in inputs.items():
        stamp = day.isoformat()
        path = root / ".publisher" / "days" / stamp / key
        builds[stamp] = artifact(path, partial(build_day, db=db, start=as_datetime(day),
                                              threshold=threshold, sites=sites, mask=mask,
                                              admin_version=admin_version, farmland=farmland))
    return builds


def map_day_builds(days, cutoff, build):
    """Supply fine cells for the map window without changing the archive day paths."""
    builds, fine_days = [], []
    for day in dates((cutoff - 7 * DAY).date(), cutoff.date() + DAY):
        path = days.get(day.isoformat())
        if path is None:
            continue
        if not has_fine_cells(path):
            # A legacy day is immutable. Only the map reads its second artifact.
            path = artifact(path.with_name(f"{path.name}-r8"),
                            partial(build, start=as_datetime(day)))
            fine_days.append(path)
        builds.append(path)
    return builds, fine_days


def build_month(path, days, admin_version):
    monthly(path, days)
    sentinel_years = {year for day in days for year in read_json(day / "sentinel-years.json")}
    changed = any((day / FARMLAND_MARK).is_file() for day in days)
    (path / "README.txt").write_text(download_readme(sentinel_years, admin_version, changed), encoding="utf-8")
    write_json(path / LAST_DAY, days[-1].parent.name)


def month_builds(root, days, first_month, admin_version, later=None, previous=None, today=None):
    """Build the monthly downloads, or with later only name the finished ones and leave the rest there."""
    groups = {}
    for stamp, path in days.items():
        month = stamp[:7]
        # A day that still grows would build its whole month again with each update.
        if month >= first_month and (later is None or stamp < today):
            groups.setdefault(month, []).append(path)
    builds = {}
    for month, paths in reversed(groups.items()):
        key = digest([str(day.relative_to(root)) for day in paths])
        path = root / ".publisher" / "months" / month / key
        build = partial(artifact, path, partial(build_month, days=paths, admin_version=admin_version))
        if later is None:
            build()
        elif not path.exists():
            path = root / previous[month] if month in previous else None
            if path is None or time.time() - path.stat().st_mtime >= DOWNLOADS_AGAIN.total_seconds():
                later.append((month, build))
            if path is None:
                continue
        builds[month] = path
    return dict(sorted(builds.items()))


def growing_downloads(months):
    """Name the last day in each monthly download that does not reach the end of its month."""
    last = {month: read_json(path / LAST_DAY) for month, path in months.items() if (path / LAST_DAY).is_file()}
    return {month: day for month, day in last.items() if date.fromisoformat(day) + DAY < month_bounds(month)[1]}


def unchanged_observations(old_days, days):
    # Starting an empty day or aging old downloads out of retention does
    # not reset the cutoff during a feed outage.
    return (
        all(old_days[stamp] == days[stamp] for stamp in old_days.keys() & days.keys())
        and not any(has_activity(days[stamp]) for stamp in days.keys() - old_days.keys())
    )


def download_days(days, daily_start, months):
    return {stamp: path for stamp, path in days.items() if stamp >= daily_start or stamp[:7] in months}


def write_changes(stage, previous, old_days, days):
    totals = {"added": 0, "updated": 0, "removed": 0}
    with (stage / "changes.ndjson.gz").open("wb") as file, \
            gzip.GzipFile(filename="", fileobj=file, mode="wb", compresslevel=5, mtime=0) as changes:
        for day in sorted(old_days.keys() | days.keys()):
            old, new = old_days.get(day), days.get(day)
            if old == new:
                continue
            for entry in changed_points(old, new):
                totals[entry["op"]] += 1
                changes.write((compact(entry) + "\n").encode("utf-8"))
    return {"previous_version": previous, "points": totals, "file": "changes.ndjson.gz"}


def retained_versions(root, latest, keep):
    versions = root / "v"
    retained = []
    while latest and len(retained) < keep:
        path = versions / latest
        if not (path / ".state.json").is_file():
            break
        retained.append(path)
        latest = read_json(path / ".state.json")["previous_version"]
    return retained


def marker_retention_bound(root):
    versions = root / "v"
    latest = read_json(root / "latest.json")["version"]
    if not VERSION.fullmatch(latest) or not (versions / latest / ".state.json").is_file():
        raise ValueError("Publication marker pruning requires a valid current snapshot")
    catalogues = set()
    for path in versions.iterdir():
        if VERSION.fullmatch(path.name) and (path / ".state.json").is_file():
            if catalogue := read_json(path / ".state.json").get("event_catalogue"):
                catalogues.add(catalogue)
    marks = [read_json(versions / catalogue / "events/.refs.json").get("watermark") for catalogue in catalogues]
    # Retained snapshots without a watermark still need the legacy markers.
    return min((oldest_writer(mark) if mark else 0 for mark in marks), default=None)


def prune_markers(db, roots):
    roots = sorted({root.resolve() for root in roots})
    with ExitStack() as locks:
        # Keep every registered directory stable until the DB transaction commits.
        for root in roots:
            if not root.is_dir():
                raise ValueError(f"Missing publication directory {root}")
            locks.enter_context(publisher_lock(root))
        bounds = [bound for root in roots if (bound := marker_retention_bound(root)) is not None]
        retain_from = min(bounds, default=0)
        if not retain_from:
            return None
        with db.transaction():
            db.execute("SET LOCAL lock_timeout = '250ms'")
            db.execute("SET LOCAL statement_timeout = '5s'")
            return db.execute(
                "SELECT * FROM prune_fire_publication_markers(%s::text::xid8)", (str(retain_from),)
            ).fetchone()


def prune(root, latest, keep, crops=None):
    versions = root / "v"
    retained = set(retained_versions(root, latest, keep))
    retirement = Retirement(root / ".publisher", time.time())
    snapshots = {path.name: path for path in versions.iterdir()
                 if VERSION.fullmatch(path.name) and (path / ".state.json").is_file()}
    expired = set(retirement.expired("versions", (name for name, path in snapshots.items() if path not in retained)))
    survivors = [path for name, path in snapshots.items() if name not in expired]
    paths = set()
    ogc_bundles = set()
    map_months = set()
    feed_objects, event_catalogues = retained_feed(root)
    for version in survivors:
        state = read_json(version / ".state.json")
        paths.update(state["days"].values())
        paths.update(state.get("fine_days", ()))
        paths.update(state["months"].values())
        ogc_bundles.update(state.get("ogc_bundles", ()))
        map_months.update(state.get("map_months", {}).values())
        if "event_catalogue" in state:
            event_catalogues.add(state["event_catalogue"])
    expired_events = retirement.expired("events", (
        path.name for path in expired_event_objects(versions, event_catalogues) if path.name not in feed_objects
    ))
    expired.update(expired_events)
    if expired:
        with tempfile.TemporaryDirectory(prefix="stage-prune-", dir=root / ".publisher") as trash:
            for name in expired:
                (versions / name).rename(Path(trash) / name)
            sync(versions)

    ogc_bundles = prune_bundles(root, retirement, ogc_bundles)

    month_objects = Months(root).prune(map_months)

    def references():
        live = month_objects | History(root).tile_objects()
        for bundle in ogc_bundles:
            live.update(read_json(versions / bundle / ".objects.json"))
        for version in survivors:
            live.update(info["path"] for info in read_json(version / "manifest.json")["files"].values()
                        if "path" in info)
        for catalogue in event_catalogues:
            folder = versions / catalogue / "events"
            if (folder / ".assets.json").is_file():
                live.update(read_json(folder / ".assets.json").values())
                live.update(path for branch in read_json(folder / ".index.json").values() for path in branch[2])
        return live

    try:
        retirement.sweep_objects(root, references)
    except sqlite3.Error as error:
        print(f"Publication object sweep deferred ({error})", flush=True)
    retirement.commit()
    for kind in ("days", "months"):
        for period in (root / ".publisher" / kind).glob("*"):
            for path in period.iterdir():
                if path.is_dir() and str(path.relative_to(root)) not in paths:
                    shutil.rmtree(path)
            if not any(period.iterdir()):
                period.rmdir()

    # Existing snapshot and change-feed retention controls the public hard
    # links. Assets with only the private pool link are now unreferenced.
    count, size = prune_crop_pool(root / ".publisher")
    if crops:
        crops.health(count, size)


def event_pointer_alias(root, enabled):
    pointer = root / "events" / "latest.json"
    linked = pointer.is_symlink() and os.readlink(pointer) == "../latest.json"
    if enabled and not linked:
        pointer.parent.mkdir(exist_ok=True)
        temporary = pointer.with_name(".latest.link")
        temporary.unlink(missing_ok=True)
        temporary.symlink_to("../latest.json")
        temporary.replace(pointer)
        sync(pointer.parent)
        sync(root)
    elif not enabled and linked:
        pointer.unlink()
        sync(pointer.parent)


def write_agency_observations(db, path, cutoff, threshold, sites, mask, admin_version, moved=frozenset()):
    with path.open("wb") as file, gzip.GzipFile(fileobj=file, filename="", mode="wb", compresslevel=5, mtime=0) as stream:
        rows = observations(db, cutoff - timedelta(days=1), cutoff, threshold, sites, mask, set(), admin_version,
                            include_inputs=True, moved=moved)
        for _, _, _, _, _, point in rows:
            if point:
                for record in point["inputs"]:
                    stream.write((compact(record) + "\n").encode())


def publish(db, root, cutoff, mask, mask_version, *, keep=12, day_count=1096, month_count=36,
            enabled_sources=None, admin_source_version=None, publish_events=False, crop_options=None,
            events_per_cycle=DEFAULT_EVENTS_PER_CYCLE, event_scope=DEFAULT_EVENT_SCOPE,
            outlook_cache=None, outlook_source=CPC_ID, ogc_url=None, ground_registry=None, outside_cache=None, forest_file=None,
            publish_briefs=False, publish_priority=False, steady_heat=False, farmland_rule=False, map_months=None,
            large_fires=None, steps=None, warm_cache=None, parks=None, seen_before=False):
    steps = steps or StepTimes()
    if (parks or seen_before) and not map_months:
        raise ValueError("Park and history files need FIMRA_PUBLISH_MONTHS=1")
    if ogc_url is not None:
        ogc_url = publication_url(ogc_url)
    with publisher_lock(root), ExitStack() as stack:
        work = root / ".publisher"
        reports = ground_reports(ground_registry, work, int(time.time())) if publish_events else {}
        stack.enter_context(db.transaction())
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        db.execute("SET LOCAL TIME ZONE 'UTC'")
        db.execute("SET LOCAL work_mem = '16MB'")
        db.execute("SET LOCAL jit = off")
        if db.execute("SELECT EXISTS (SELECT FROM workspaces) AS agency").fetchone()["agency"]:
            raise ValueError("The publisher requires a dedicated database with no agency workspaces")
        for abandoned in work.glob("stage-*"):
            shutil.rmtree(abandoned)
        for kind in ("days", "months"):
            (work / kind).mkdir(parents=True, exist_ok=True)
        sync(work)

        threshold, sites = settings(db)
        current_file = root / "latest.json"
        previous = read_json(current_file)["version"] if current_file.is_file() else None
        if previous and cutoff < version_time(previous):
            # A corrected clock or a manual run must not replace a newer map.
            raise ValueError("A newer map is already published")
        previous_path = root / "v" / previous if previous else None
        state = read_json(previous_path / ".state.json") if previous_path else {}
        old_days = {key: root / value for key, value in state.get("days", {}).items()}
        admin_version = admin_archive_version(db, admin_source_version, state.get("admin_version"))
        policy = digest([SCHEMA_VERSION, mask_version, threshold, sites, admin_version, POINT_SOURCES])

        day_start = cutoff.date() - (day_count - 1) * DAY
        map_start = (cutoff - timedelta(days=7)).date()
        month_floor = month_before(cutoff.date(), month_count - 1)
        first = min(day_start, map_start, month_floor, *([ARCHIVE_START.date()] if map_months else []))
        last = cutoff.date() + DAY
        area_start = min(ARCHIVE_START.date(), map_start)
        archive = archive_days(db, cutoff)
        input_start = min(first, area_start)
        context_version = os.environ.get("FIMRA_CONTEXT_REFERENCE_VERSION") or None
        steady = steady_places(db, work, cutoff) if steady_heat else None
        farmland = publication_farmland.NOTHING
        if farmland_rule:
            if not context_version:
                raise ValueError("The farmland rule needs FIMRA_CONTEXT_REFERENCE_VERSION")
            farmland = publication_farmland.moved_hotspots(
                db, threshold, sites, mask, mask_version, context_version, steady, work)
            steps("farmland rule")
        inputs = day_inputs(db, min(input_start, min(archive, default=input_start)), last, policy, admin_version, farmland)
        download_first = first_observation_day(db, first, last) if next(iter(inputs), last) < first else first
        days = day_builds(db, root, {day: key for day, key in inputs.items() if day >= download_first},
                          threshold, sites, mask, admin_version, farmland)
        steps("days")
        later = [] if map_months else None
        months = month_builds(root, days, month_floor.isoformat()[:7], admin_version, later,
                              state.get("months", {}), cutoff.date().isoformat())
        steps("months")
        large = None
        if large_fires:
            if not (publish_events and map_months):
                # The fires of past seasons have no page. Their months have to list them.
                raise ValueError("The rule for large fires needs FIMRA_PUBLISH_EVENTS=1 and FIMRA_PUBLISH_MONTHS=1")
            large_fires.update(db, mask, mask_version, sites, steady)
            # Change every label in one update, when the fires and all months are there.
            if large_fires.switch and large_fires.ready() and (
                    state.get("large_rule") == LARGE_RULE or map_months.complete(
                        inputs, days, cutoff, large_fires.months(IST, farmland.events))):
                large = large_fires.ids(farmland.events)
            elif large_fires.switch:
                print("The rule for large fires waits until its fires and months are ready", flush=True)
            steps("large fires")
        feeds = freshness(db, cutoff)
        if enabled_sources:
            feeds["enabled_sources"] = enabled_sources
        steps("feed status")
        data_cutoff = cutoff
        polls = [feed for feed in feeds["feeds"] if feed["kind"] == "poll"]
        retain_map = (bool(previous_path) and bool(polls) and all(feed["status"] == "failed" for feed in polls)
                      and state["policy"] == policy and unchanged_observations(old_days, days))
        if retain_map:
            data_cutoff = datetime.fromisoformat(state["map_as_of"])
        fine_map_days, fine_days = map_day_builds(
            old_days | days if retain_map else days, data_cutoff,
            partial(build_day, db=db, threshold=threshold, sites=sites, mask=mask,
                    admin_version=admin_version, farmland=farmland),
        )
        places = place_registry(db, admin_version)
        stationary = stationary_roots(db, archive)
        recurrence = recurrence_inputs(archive, inputs, stationary, policy)
        recurrence_seasons = season_coverage(archive, cutoff)
        covered = complete_archive_days(archive) if publish_briefs else set()
        priority_seasons = None
        recurrence_identity = [RECURRENCE_SCHEMA, recurrence, places, recurrence_seasons]
        if publish_briefs and publish_priority:
            priority_seasons = full_seasons(covered, cutoff.astimezone(IST).date())
            recurrence_identity.append([BRIEFS_SCHEMA, priority_seasons])
        steps("season inputs")
        area_inputs = {day.isoformat(): key for day, key in inputs.items() if day >= area_start}
        area_cache = stack.enter_context(refreshed_cache(
            work / f"area-counts-v{AREA_SCHEMA}.sqlite3", db, area_inputs, data_cutoff, threshold=threshold,
            sites=sites, mask=mask, admin_version=admin_version, moved=farmland.hotspots,
        ))
        steps("area counts")
        state_data = {
            "asset_layout": 1,
            "delivery_index": 1,
            "policy": policy,
            "admin_version": admin_version,
            "days": {stamp: str(path.relative_to(root)) for stamp, path in days.items()},
            "fine_days": [str(path.relative_to(root)) for path in fine_days],
            "months": {stamp: str(path.relative_to(root)) for stamp, path in months.items()},
            "daily_start": day_start.isoformat(),
            "map_as_of": utc_text(data_cutoff),
            "map_point_fields": MAP_POINT_FIELDS,
            "fire_groups": FIRE_GROUPS_SCHEMA,
            "as_of": utc_text(cutoff),
            "area_inputs": digest([AREA_SCHEMA, area_inputs, places]),
            "recurrence_inputs": digest(recurrence_identity),
        }
        if publish_briefs:
            state_data["briefs"] = BRIEFS_SCHEMA
        if steady:
            state_data["steady_heat"] = steady.digest
        if farmland_rule:
            state_data["farmland"] = publication_farmland.VERSION
        if large is not None:
            state_data["large_rule"] = LARGE_RULE
        if ogc_url:
            state_data["ogc"] = [OGC_LAYOUT, ogc_url, event_scope]
        sentinel_years = {year for path in days.values() for year in read_json(path / "sentinel-years.json")}
        sentinel_years.update(int(year) for (year,) in area_cache.execute(
            "SELECT DISTINCT substr(utc_day, 1, 4) FROM daily WHERE family = 'slstr'"))
        event_pointer, event_sources, feed_release, crops = None, None, None, None
        if publish_events and crop_options:
            crops = stack.enter_context(crop_publication(work, cutoff, crop_options))
        if publish_events:
            state_data["agency_observations"] = 1
            catalogue, event_pointer, event_sources, event_years, event_progress = build_events(
                db, root, cutoff, mask, sites, policy, state.get("event_catalogue"),
                context_version=context_version,
                publication_year=cutoff.year, crops=crops,
                settlement_bands=os.environ.get("FIMRA_FIRE_SETTLEMENT_BANDS", "0") == "1",
                limit=events_per_cycle, event_scope=event_scope, ground_reports=reports,
                steady=steady, moved=farmland.events, large=large,
            )
            state_data["event_catalogue"] = catalogue
            steps("fire pages")
            sentinel_years.update(event_years)
            feed_release = build_feed(db, root, catalogue, cutoff, mask, mask_version, sites, events_per_cycle, steady,
                                      publication_farmland.VERSION if farmland_rule else None, large)
            steps("change feed")
        if map_months:
            map_months.plan(inputs, days, places, state_data.get("event_catalogue"),
                            work / f"area-counts-v{AREA_SCHEMA}.sqlite3", data_cutoff, later,
                            large_fires=large_fires, moved=farmland.events, by_rule=large is not None)
            state_data["map_months"] = map_months.current()
        viewer = None
        if parks or seen_before:
            viewer = History(root)
            month_index = map_months.index(growing_downloads(months))
            try:
                viewer_state = viewer.ready(month_index["months"], data_cutoff, parks, seen_before)
            except (OSError, ValueError, sqlite3.Error) as error:
                viewer_state = {}, {}, {}
                print(f"Prepared park and history files unavailable ({error})", flush=True)
            state_data["viewer_inputs"] = digest([parks and parks.identity, seen_before, viewer_state])
            steps("park and history inputs")
        outlook_status, outlook_record = (outlook_at(outlook_cache, outlook_source, cutoff)
                                          if outlook_cache is not None else (None, None))
        if outlook_status:
            state_data["outlook_inputs"] = digest([outlook_status, outlook_record, admin_version, places])
        alerts, alert_areas, outside = None, None, {}
        if outside_cache is not None:
            alerts, alert_areas = official_alerts.current_alerts(
                outside_cache, cutoff, places, partial(official_alerts.touched_districts, db, admin_version))
            forecast = weather_forecast.current_forecast(outside_cache, cutoff)
            state_data["outside"] = digest([alerts, alert_areas, forecast and forecast["cycle_at"]])
            if alerts:
                outside["official_alerts"] = official_alerts.SACHET_SOURCE
            if forecast:
                outside["weather_forecast"] = GFS_SOURCE
        forest = None
        if forest_file and publish_events:
            forest = publication_forest.forest_units(root, work, state_data["event_catalogue"], forest_file)
            state_data["forest"] = digest(forest)
            outside["forest_units"] = publication_forest.SOURCE
        snapshot_rights = rights(sentinel_years, admin_version, event_sources=event_sources, recurrence=True,
                                 publication_year=cutoff.year,
                                 outlook_source=outlook_status.get("attribution") if outlook_status else None,
                                 briefs=publish_briefs, priority=priority_seasons is not None, outside=outside,
                                 farmland=farmland_rule, parks=parks is not None, seen_before=seen_before)
        steps("outside data")
        cycle = digest([state_data, feeds, snapshot_rights])
        if state.get("cycle") == cycle:
            event_pointer_alias(root, publish_events)
            promote_ogc(root, previous, ogc_url is not None)
            promote_feed(root, feed_release)
            prune(root, previous, keep, crops)
            steps("remove old versions")
            if publish_events:
                print(f"Event rebuild: {event_progress[0]} of {event_progress[1]} current", flush=True)
            return previous
        version = cutoff.strftime("%Y%m%dT%H%M%SZ") + "-" + digest([cycle, previous])[:20]

        version_root = root / "v"
        version_root.mkdir(exist_ok=True)
        published = version_root / version
        # If a process died after promoting the version but before replacing
        # the pointer, the completed directory can be adopted on retry.
        if not published.exists():
            with tempfile.TemporaryDirectory(prefix="stage-", dir=work) as temp:
                stage = Path(temp) / "version"
                stage.mkdir()
                scratch = Path(temp) / "files"
                scratch.mkdir()
                prior_manifest = read_json(previous_path / "manifest.json") if previous else {}
                previous_files = prior_manifest.get("files", {})
                store = ObjectStore(root, Path(temp) / "assets",
                                    (info["path"] for info in previous_files.values() if "path" in info))
                files = {}
                for stamp, path in days.items():
                    if stamp >= day_start.isoformat():
                        add_downloads(store, path, f"daily/{stamp}", files)
                for stamp, path in months.items():
                    add_downloads(store, path, f"monthly/{stamp}", files)
                steps("download files")
                output = AreaFiles(store, previous_path, previous_files)
                output.put("downloads.json", None, {
                    name: {"bytes": info["bytes"], "sha256": info["sha256"]} for name, info in files.items()
                })
                map_days = [path for stamp, path in days.items() if stamp >= map_start.isoformat()]
                if retain_map and state.get("map_point_fields") == MAP_POINT_FIELDS:
                    # An older publisher held these points and coarse cells at the
                    # same cutoff, but had no fine cells yet.
                    missing = tuple(n for n in FINE_RESOLUTIONS if f"h3-r{n}.json" not in previous_files)
                    if missing:
                        map_cells(scratch, fine_map_days, data_cutoff, missing)
                    for file in MAP_FILES:
                        if file in FINE_MAP_FILES and file not in previous_files:
                            output.move(file, scratch / file)
                        else:
                            output.reuse(file)
                    map_budget = prior_manifest["map_budget"]
                else:
                    map_budget = map_layers(scratch, fine_map_days, data_cutoff)
                    for file in MAP_FILES:
                        output.move(file, scratch / file)
                steps("map layers")
                old_downloads = download_days(old_days, state["daily_start"], state["months"]) if previous else {}
                downloads = download_days(days, state_data["daily_start"], months)
                changes = write_changes(scratch, previous, old_downloads, downloads)
                steps("changes")
                output.put("freshness.json", 100_000, feeds)
                output.put("rights.json", 100_000, snapshot_rights)
                if ogc_url:
                    state_data["ogc_bundles"] = write_ogc(
                        stage, root, ogc_url, data_cutoff, days, snapshot_rights,
                        output.files["rights.json"]["path"], state_data.get("event_catalogue"), cutoff, event_scope,
                    )
                    steps("OGC files")
                output.move(changes["file"], scratch / changes["file"])
                linked_events = hotspot_events(
                    db, root, state_data["event_catalogue"], map_days, data_cutoff) if publish_events else {}
                large_marks = large_events(root, state_data["event_catalogue"]) if publish_events else ()
                output.put(FIRE_GROUPS, None,
                           fire_groups(db, map_days, data_cutoff, stationary, linked_events, steady, large_marks))
                steps("map groups")
                if publish_events:
                    output.put(HOTSPOT_EVENTS, None, linked_events)
                    if retain_map and AGENCY_POINTS in previous_files:
                        output.reuse(AGENCY_POINTS)
                    else:
                        write_agency_observations(db, scratch / AGENCY_POINTS, data_cutoff, threshold, sites, mask,
                                                  admin_version, farmland.hotspots)
                        output.move(AGENCY_POINTS, scratch / AGENCY_POINTS)
                    steps("agency records")
                write_recurrence(
                    output, scratch,
                    state.get("recurrence_inputs") == state_data["recurrence_inputs"],
                    work, db, recurrence, archive, stationary, places, recurrence_seasons,
                    threshold=threshold, sites=sites,
                    mask=mask, admin_version=admin_version, priority_seasons=priority_seasons,
                    moved=farmland.hotspots,
                )
                steps("season map")
                if outlook_status:
                    write_outlook(output, scratch, state.get("outlook_inputs") == state_data["outlook_inputs"],
                                  db, admin_version, places, mask, outlook_status, outlook_record)
                if alerts:
                    output.put(official_alerts.ALERTS, 100_000, alerts)
                    output.put(official_alerts.AREAS, None, alert_areas)
                if "weather_forecast" in outside:
                    weather_forecast.write_forecast(output, forecast)
                if forest is not None:
                    publication_forest.write_forest(output, forest)
                steps("outside files")
                if map_months:
                    output.put(MONTHS_INDEX, 20_000, month_index if viewer else map_months.index(growing_downloads(months)))
                if seen_before:
                    viewer.write(output, viewer_state, archive, data_cutoff)
                if parks:
                    parks.write(output, fine_map_days, data_cutoff, viewer_state[2])
                if viewer:
                    steps("park and history files")
                area_state_path = previous_path / ".areas.json" if previous else None
                prior = read_json(area_state_path) if area_state_path and area_state_path.is_file() else {}
                if prior.get("schema_version") != AREA_SCHEMA:
                    prior = {}
                area_state = write_areas(output, prior, area_cache, places, data_cutoff, feeds)
                write_json(stage / ".areas.json", {**area_state, "schema_version": AREA_SCHEMA})
                steps("area files")
                if publish_briefs:
                    brief_state_path = previous_path / ".briefs.json" if previous else None
                    prior = read_json(brief_state_path) if brief_state_path and brief_state_path.is_file() else {}
                    brief_state = write_briefs(output, root, db, area_cache, prior, places, cutoff, covered,
                                               state_data.get("event_catalogue"),
                                               None if large is None else large_fires.facts(farmland.events))
                    write_json(stage / ".briefs.json", brief_state)
                    steps("briefs")
                files.update(output.files)
                write_json(stage / "manifest.json", {
                    "asset_layout": 1, "version": version, "schema_version": SCHEMA_VERSION, "generated_at": utc_text(cutoff),
                    "map_as_of": utc_text(data_cutoff), "classification": threshold,
                    "country_mask": mask_version,
                    "map_budget": map_budget, "changes": changes, "files": files, **snapshot_rights,
                })
                write_json(stage / ".state.json", {**state_data, "cycle": cycle, "previous_version": previous})
                store.commit()
                sync_tree(stage)
                stage.rename(published)
                sync(version_root)
                sync(work)
                steps("save version")
        # Only the pointer varies at this location. The whole version is now
        # addressable even if a client reads the pointer during replacement.
        manifest = read_json(published / "manifest.json")
        files = manifest["files"]
        recent_days = dates((data_cutoff - 7 * DAY).date(), data_cutoff.date() + DAY)
        pointer = {
            "asset_layout": 1, "version": version, "generated_at": utc_text(cutoff), "map_as_of": utc_text(data_cutoff),
            "manifest": f"v/{version}/manifest.json",
            **{key: files[name]["path"] for key, name in {
                "freshness": "freshness.json", "rights": "rights.json",
                "changes": "changes.ndjson.gz", "points_24h": MAP_FILES[0], "points_7d": MAP_FILES[1],
                "areas": "areas/index.json",
                "state_directory": STATE_DIRECTORY, "downloads": "downloads.json",
                "recurrence": RECURRENCE_INDEX, "fire_groups": FIRE_GROUPS,
            }.items()},
            "h3": {str(n): files[f"h3-r{n}.json"]["path"] for n in MAP_RESOLUTIONS},
            "daily_points": {day: files[f"daily/{day}/points.csv"]["path"]
                             for day in map(str, recent_days) if f"daily/{day}/points.csv" in files},
            "map_budget": manifest["map_budget"],
            "points_7d_bytes": files[MAP_FILES[1]]["bytes"],
        }
        if OUTLOOK_INDEX in files:
            pointer["outlook"] = files[OUTLOOK_INDEX]["path"]
        if official_alerts.ALERTS in files:
            pointer["official_alerts"] = files[official_alerts.ALERTS]["path"]
            pointer["official_alert_areas"] = files[official_alerts.AREAS]["path"]
        if weather_forecast.INDEX in files:
            pointer["weather_forecast"] = files[weather_forecast.INDEX]["path"]
        if publication_forest.INDEX in files:
            pointer["forest_units"] = files[publication_forest.INDEX]["path"]
        for key, name in (("months", MONTHS_INDEX), ("parks", PARKS_INDEX), ("seen_before", HISTORY_INDEX)):
            if name in files:
                pointer[key] = files[name]["path"]
        if BRIEFS_INDEX in files:
            pointer["briefs"] = files[BRIEFS_INDEX]["path"]
        if RECURRENCE_TILES in files:
            pointer["recurrence_tiles"] = files[RECURRENCE_TILES]["path"]
        if large is not None:
            pointer["large_rule"] = LARGE_RULE
        if event_pointer is not None:
            pointer["events"] = event_pointer
            if HOTSPOT_EVENTS in files:
                pointer["hotspot_events"] = files[HOTSPOT_EVENTS]["path"]
            pointer["agency_observations"] = files[AGENCY_POINTS]["path"]
            pointer["agency_observations_sha256"] = files[AGENCY_POINTS]["sha256"]
        else:
            event_pointer_alias(root, False)
        if ogc_url:
            pointer["ogc"] = "ogc"
        temporary_pointer = root / ".latest.json"
        write_json(temporary_pointer, pointer)
        sync(temporary_pointer)
        # Both entry points resolve the same atomic pointer. The public
        # handler confines symlinks to the publication directory.
        area_pointer = root / "areas" / "latest.json"
        if not area_pointer.is_symlink() or os.readlink(area_pointer) != "../latest.json":
            area_pointer.parent.mkdir(exist_ok=True)
            alias = area_pointer.with_name(".latest.link")
            alias.unlink(missing_ok=True)
            alias.symlink_to("../latest.json")
            alias.replace(area_pointer)
            sync(area_pointer.parent)
        if warm_cache:
            # The files are in place and no reader knows of them yet, so the CDN can fetch them before the first reader does.
            steps("pointer")
            warm_cache(root, pointer)
            steps("warm cache")
        temporary_pointer.replace(current_file)
        sync(root)
        if publish_events:
            event_pointer_alias(root, True)
        promote_ogc(root, version, ogc_url is not None)
        promote_feed(root, feed_release)
        steps("pointer")
        prune(root, version, keep, crops)
        steps("remove old versions")
        if publish_events:
            print(f"Event rebuild: {event_progress[0]} of {event_progress[1]} current", flush=True)
        return version


def env_number(name, default, minimum, maximum):
    count = int(os.environ.get(name, default))
    if not minimum <= count <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")
    return count


def configured_sources():
    switches = {source: f"FIMRA_{source.upper()}_ENABLED" for source in SOURCES}
    # Accept the true values used by the public API's strconv.ParseBool.
    return {
        source: os.environ[name] in ("1", "t", "T", "true", "TRUE", "True")
        for source, name in switches.items() if name in os.environ
    }


def after_update(map_months, large_fires, seconds, parks=None, seen_before=False):
    """Read the older large fires and build the months that wait, until the time is over."""
    started = time.monotonic()
    if large_fires:
        try:
            with psycopg.connect(os.environ["FIMRA_DATABASE_URL"], row_factory=dict_row) as db:
                # Reading the archive takes hours. The other half is for the months that the public sees.
                large_fires.fill(db, seconds / 2)
        except psycopg.Error as error:
            print(f"Large fires not read (SQLSTATE {error.sqlstate})", flush=True)
    map_months.refresh(seconds - (time.monotonic() - started))
    if parks or seen_before:
        day_paths = {path.parent.name: path for paths in map_months.paths.values() for path in paths}
        history, inputs = History(map_months.root), map_months.viewer_inputs()
        while history.prepare(inputs, day_paths, parks, seen_before, map_months.as_of,
                              seconds - (time.monotonic() - started), map_months.keys):
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("once", "watch"))
    args = parser.parse_args()
    if os.environ.get("FIMRA_PROFILE") != "public":
        parser.error("Set FIMRA_PROFILE=public to publish")
    root = Path(os.environ["FIMRA_PUBLISH_DIR"])
    mask = natural_earth_mask(Path(os.environ["FIMRA_PUBLISH_MASK"]))
    interval = env_number("FIMRA_PUBLISH_INTERVAL", 300, 60, 86400)
    keep = env_number("FIMRA_PUBLISH_KEEP_VERSIONS", 12, 2, 288)
    days = env_number("FIMRA_PUBLISH_DAILY_DAYS", 1096, 1, 3660)
    months = env_number("FIMRA_PUBLISH_MONTHLY_MONTHS", 36, 1, 120)
    enabled_sources = configured_sources()
    admin_source_version = os.environ.get("FIMRA_ADMIN_SOURCE_VERSION")
    publish_events = os.environ.get("FIMRA_PUBLISH_EVENTS", "0") == "1"
    publish_briefs = os.environ.get("FIMRA_PUBLISH_BRIEFS", "0") == "1"
    publish_priority = os.environ.get("FIMRA_PUBLISH_BRIEF_PRIORITY", "0") == "1"
    steady_heat = os.environ.get("FIMRA_PUBLISH_STEADY_HEAT", "0") == "1"
    farmland_rule = os.environ.get("FIMRA_PUBLISH_FARMLAND_RULE", "0") == "1"
    ogc_url = os.environ.get("FIMRA_PUBLISH_OGC_URL", OGC_URL) if os.environ.get("FIMRA_PUBLISH_OGC", "0") == "1" else None
    warm_url = os.environ.get("FIMRA_PUBLISH_WARM_URL")
    warm_cache = partial(warm, warm_url, site_origin(os.environ.get("FIMRA_PUBLISH_WARM_ORIGIN"))) if warm_url else None
    events_per_cycle = env_number("FIMRA_PUBLISH_EVENTS_PER_CYCLE", DEFAULT_EVENTS_PER_CYCLE, 1, 1_000_000)
    event_scope = os.environ.get("FIMRA_PUBLISH_EVENT_SCOPE", DEFAULT_EVENT_SCOPE)
    marker_roots = os.environ.get("FIMRA_PUBLISH_MARKER_ROOTS")
    ground_registry = os.environ.get("FIMRA_GROUND_REPORT_REGISTRY")
    map_months = Months(root) if os.environ.get("FIMRA_PUBLISH_MONTHS", "0") == "1" else None
    parks_path = os.environ.get("FIMRA_PUBLISH_PARKS_FILE")
    seen_before = os.environ.get("FIMRA_PUBLISH_SEEN_BEFORE", "0") == "1"
    if (parks_path or seen_before) and not map_months:
        parser.error("Park and history files need FIMRA_PUBLISH_MONTHS=1")
    parks = None
    if parks_path:
        try:
            parks = Parks.load(Path(parks_path))
        except (OSError, KeyError, ValueError, TypeError) as error:
            print(f"Park reference unavailable ({error})", flush=True)
    large_rule = os.environ.get("FIMRA_PUBLISH_LARGE_RULE", "0")
    if large_rule not in ("0", "prepare", "1"):
        parser.error("FIMRA_PUBLISH_LARGE_RULE must be 0, prepare or 1")
    large_fires = LargeFires(root / ".publisher", switch=large_rule == "1") if large_rule != "0" else None
    months_seconds = env_number("FIMRA_PUBLISH_MONTHS_SECONDS", 120, 10, 600)

    outlook_cache, outlook_source = None, CPC_ID
    if os.environ.get("FIMRA_FIRE_WEATHER_OUTLOOK") == "1":
        outlook_source = source_id(os.environ.get("FIMRA_OUTLOOK_SOURCE", "cpc"))
        outlook_cache = Path(os.environ["FIMRA_OUTLOOK_CACHE"])
    outside_cache = Path(os.environ["FIMRA_OUTSIDE_CACHE"]) if os.environ.get("FIMRA_OUTSIDE_FEEDS") else None
    forest_file = Path(os.environ["FIMRA_FOREST_UNITS"]) if os.environ.get("FIMRA_FOREST_UNITS") else None
    crop_options = None
    if publish_events and os.environ.get("FIMRA_FIRE_IMAGERY_CROPS", "0") == "1":
        crop_options = (
            env_number("FIMRA_FIRE_IMAGERY_CROPS_BUDGET_BYTES", DEFAULT_TOTAL, 1, 1024**4),
            env_number("FIMRA_FIRE_IMAGERY_CROPS_EVENT_BYTES", DEFAULT_EVENT, 1, 1024**2),
            env_number("FIMRA_FIRE_IMAGERY_CROPS_PER_CYCLE", DEFAULT_PER_CYCLE, 1, 20),
        )

    while True:
        cutoff = datetime.fromtimestamp(int(time.time()) // interval * interval, UTC)
        started = time.monotonic()
        steps, result = StepTimes(), "failed"
        try:
            with psycopg.connect(os.environ["FIMRA_DATABASE_URL"], row_factory=dict_row) as db:
                version = publish(db, root, cutoff, mask, MASK_VERSION, keep=keep, day_count=days, month_count=months,
                                  enabled_sources=enabled_sources, admin_source_version=admin_source_version,
                                  publish_events=publish_events, crop_options=crop_options,
                                  events_per_cycle=events_per_cycle, event_scope=event_scope,
                                  publish_briefs=publish_briefs, publish_priority=publish_priority,
                                  steady_heat=steady_heat, farmland_rule=farmland_rule, map_months=map_months, large_fires=large_fires,
                                  outlook_cache=outlook_cache, outlook_source=outlook_source, ogc_url=ogc_url,
                                  outside_cache=outside_cache, forest_file=forest_file,
                                  ground_registry=Path(ground_registry) if ground_registry else None, steps=steps,
                                  warm_cache=warm_cache, parks=parks, seen_before=seen_before)
                if marker_roots and publish_events:
                    try:
                        counts = prune_markers(db, [root, *(Path(path) for path in marker_roots.split(os.pathsep) if path)])
                    except psycopg.Error as error:
                        print(f"Publication marker pruning skipped (SQLSTATE {error.sqlstate})", flush=True)
                    except (OSError, ValueError, TypeError, KeyError) as error:
                        print(f"Publication marker pruning skipped ({error})", flush=True)
                    else:
                        if counts and any(counts.values()):
                            print(f"Pruned publication markers: {counts['event_rows']} event, "
                                  f"{counts['context_rows']} context", flush=True)
            result = version
            if crop_options:
                imagery_health = read_json(root / ".publisher" / "imagery-health.json")
                print(f"Fire Map imagery storage {compact(imagery_health)}", flush=True)
            print(f"Fire Map {version} ready in {time.monotonic() - started:.1f}s", flush=True)
        except (psycopg.Error, OSError, ValueError, RuntimeError) as error:
            # Connection errors may include configuration details. Log only
            # their class so credentials cannot enter the publisher log.
            if isinstance(error, psycopg.Error):
                detail = f" (SQLSTATE {error.sqlstate})" if error.sqlstate else ""
            else:
                detail = f" ({error})"
            print(f"Fire Map publish failed: {type(error).__name__}{detail}", flush=True)
            if args.mode == "once":
                return 1
        finally:
            try:
                steps.save(root / ".publisher", cutoff, result)
            except OSError as error:
                print(f"Fire Map step times not saved ({error})", flush=True)
        if map_months and result != "failed":
            # The new map is already public. Stop in time for the next one.
            spare = months_seconds if args.mode == "once" else min(
                months_seconds, interval - time.time() % interval - MONTHS_MARGIN)
            try:
                with publisher_lock(root):
                    after_update(map_months, large_fires, spare, parks, seen_before)
            except (OSError, ValueError, RuntimeError, KeyError, sqlite3.Error, pa.ArrowException) as error:
                print(f"Months not built ({error})", flush=True)
        if args.mode == "once":
            return 0
        time.sleep(interval - time.time() % interval)


if __name__ == "__main__":
    raise SystemExit(main())
