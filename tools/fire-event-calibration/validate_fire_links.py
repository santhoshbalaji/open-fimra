"""Compare the shadow linker with the calibration replay on identical inputs."""

import argparse
import hashlib
import json
import os
import resource
import sys
import time
from collections import Counter, defaultdict
from contextlib import closing
from datetime import date, timedelta
from itertools import chain
from pathlib import Path
from tempfile import TemporaryDirectory

from shapely import box, from_wkb, to_wkb

from feature_export import day_start
from parameters import Parameters, outside_repo, read_json, validate_config
from replay import Sample, cluster, coarse_matches, database, event_metrics, import_features, link, load_manifest
from replay import CLUSTER_TABLES, FEATURE_TABLE
from fire_clusters import DAY, VERSION, transaction_settings, utc_days
from fire_link_geometry import Cluster, Coarse, coarse_links, group_attributes, pass_starts, temporal_links
from fire_links import cluster_inputs, coarse_inputs, connect, large_group_keys, parameters_for
from publication_rows import settings


def reference_key(group):
    return hashlib.sha256(group.encode()).hexdigest()[:32] if group is not None else None


def ranked(keys):
    return tuple(sorted(map(reference_key, keys)))


def compare(expected, actual, scope):
    if expected != actual:
        different = sum(expected[key] != actual[key] for key in expected.keys() & actual.keys())
        raise ValueError(f"Parity failed for {scope} ({len(expected.keys() - actual.keys())} missing, "
                         f"{len(actual.keys() - expected.keys())} extra, {different} changed)")


def reference_clusters(db, assigned, current=()):
    db.executescript(CLUSTER_TABLES)
    for item, group in chain(assigned, ((item, None) for item in current)):
        x0, y0, x1, y1 = item.shape.bounds
        row = db.execute("""
            INSERT INTO clusters (key, pass_key, observed, footprint, viirs, eligible, fixed,
                                  min_x, min_y, max_x, max_y, width, utc_event, member_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        """, (item.key, item.pass_key, item.observed, to_wkb(item.shape), item.viirs, item.eligible, item.fixed,
              x0, y0, x1, y1, reference_key(group), item.key))
        db.execute("INSERT INTO search VALUES (?, ?, ?, ?, ?, ?, ?)",
                   (row.lastrowid, x0, x1, y0, y1, item.observed, item.observed))


def reference_temporal(db, params):
    out = {}
    db.execute("CREATE INDEX clusters_validation_event ON clusters (utc_event, pass_key)")
    link(db, params, "utc_event", Sample(1), defaultdict(Counter),
         decision=lambda key, *values: out.update({key: tuple(values)}))
    return out


def reference_coarse(db, params):
    out = {}
    coarse_matches(db, params, "utc_event", Sample(1), defaultdict(Counter),
                   decision=lambda key, *values: out.update({key: tuple(values)}))
    return out


def reference_attributes(db, params):
    out = {}
    event_metrics(db, params, "utc_event", Sample(1), defaultdict(Counter),
                  decision=lambda key, *values: out.update({key: tuple(values)}))
    return out


def production_replay(items, coarse, params):
    linked = {}
    assignments = {}
    groups = defaultdict(list)
    assigned = []
    # Use the same UTC ownership and prior-link handoff as the daily worker.
    core = defaultdict(list)
    for item in items:
        core[int(item.observed // 86400)].append(item)
    history = []
    occupied = set()
    window = params["maximum_gap_hours"] * 3600
    for day, current in sorted(core.items()):
        history = [(item, group) for item, group in history if item.observed >= day * 86400 - window]
        for item, result in temporal_links(current, history, occupied, params):
            groups[result.group].append(item)
            assigned.append((item, result.group))
            linked[item.key] = (reference_key(result.group), result.previous, result.outcome, ranked(result.candidates))
            occupied.add((result.group, item.pass_key))
        history.extend(assigned[-len(current):])

    hours = max(params["coarse_match_hours"], params["meteosat_match_hours"])
    coarse_days = defaultdict(list)
    for observation in coarse:
        coarse_days[int(observation.observed // 86400)].append(observation)
    for day, observations in coarse_days.items():
        start, end = day * 86400 - hours * 3600, (day + 1) * 86400 + hours * 3600
        neighbors = [(item, group) for item, group in assigned if start <= item.observed <= end]
        for observation, (outcome, group, keys) in coarse_links(observations, neighbors, params):
            assignments[observation.key] = outcome, reference_key(group), ranked(keys)

    attributes = {}
    for group, members in groups.items():
        starts = pass_starts((item.pass_key.split("|")[0], timedelta(seconds=item.observed)) for item in members)
        passes = len({(satellite, start) for (satellite, _), start in starts.items()})
        viirs = sum(item.viirs for item in members)
        eligible = sum(item.eligible for item in members)
        fixed = any(item.fixed for item in members)
        bounds = list(zip(*(item.shape.bounds for item in members)))
        extent, tier, public = group_attributes(
            params, passes, viirs, eligible, fixed, (min(bounds[0]), min(bounds[1]), max(bounds[2]), max(bounds[3])),
        )
        attributes[reference_key(group)] = (
            passes, viirs, eligible, fixed, members[0].observed, members[-1].observed, extent, tier, public,
        )
    return linked, assignments, attributes


def compare_replay(db, params):
    items = [Cluster(row["key"], row["pass_key"], row["observed"], from_wkb(row["footprint"]),
                     bool(row["fixed"]), row["viirs"], row["eligible"])
             for row in db.execute("SELECT * FROM clusters")]
    coarse = [Coarse(row["key"], row["instrument"], row["observed"], from_wkb(row["footprint"]))
              for row in db.execute("SELECT * FROM features WHERE instrument IN ('MODIS', 'SLSTR', 'SEVIRI')")]
    start = time.perf_counter()
    linked, matched, groups = production_replay(items, coarse, params)
    seconds = time.perf_counter() - start
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024**2 if sys.platform == "darwin" else 1024)
    cfg = Parameters(**params)
    compare(reference_temporal(db, cfg), linked, "temporal assignments")
    compare(reference_coarse(db, cfg), matched, "coarse assignments")
    compare(reference_attributes(db, cfg), groups, "group attributes")
    return dict(clusters=len(items), coarse=len(coarse), groups=len(groups), production_seconds=round(seconds, 3),
                rows_per_second=round((len(items) + len(coarse)) / seconds), process_peak_rss_mib=round(peak, 1))


def fixture():
    params = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")["parameters"]
    items = [
        Cluster("a", "p1", 3600, box(0, 0, 100, 100), False, 2, 1),
        Cluster("b", "p1", 3600, box(2200, 0, 2300, 100), False, 2, 0),
        Cluster("bridge", "p2", 7200, box(100, 0, 2200, 100), False, 6, 3),
        Cluster("late", "p3", 7200 + 86400, box(500, 0, 600, 100), False, 1, 1),
        Cluster("known-heat", "p3", 7200 + 86400, box(500, 0, 600, 100), True, 1, 1),
    ]
    with closing(database(":memory:")) as db:
        reference_clusters(db, [], items)
        db.executescript(FEATURE_TABLE)
        for key, instrument, shape in [("wide", "MODIS", box(0, 0, 2300, 100)),
                                       ("narrow", "SLSTR", box(0, 0, 100, 100)),
                                       ("far", "SEVIRI", box(4000, 0, 4100, 100))]:
            db.execute("INSERT INTO features (key, instrument, observed, footprint) VALUES (?, ?, ?, ?)",
                       (key, instrument, 3600, to_wkb(shape)))
        return compare_replay(db, params)


def exported_range(path, start, end):
    root = outside_repo(path)
    manifest = load_manifest(root)
    selected = {day.isoformat() for day in utc_days(start, end)}
    manifest["days"] = [day for day in manifest["days"] if day["day"] in selected]
    if {day["day"] for day in manifest["days"]} != selected:
        raise ValueError("The requested UTC range is missing days from the feature export")
    cfg = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")
    params = validate_config(cfg)
    threshold = manifest["configuration"]["threshold"]["tree_cover_threshold"]
    with TemporaryDirectory(prefix="fimra-link-validation-") as temp, closing(database(Path(temp) / "reference.sqlite")) as db:
        imported = import_features(db, root, manifest, False, 0, 0, 0, 0, "provider")
        cluster(db, params, threshold, Counter(), Sample(1), 25_000, defaultdict(Counter), False)
        return dict(observations=imported["exported"], **compare_replay(db, cfg["parameters"]))


def stored_group_attributes(db, ref, version, day, params):
    keys = """
        SELECT DISTINCT group_key FROM fire_provisional_cluster_links WHERE (parameter_version, day) = (%s, %s)
    """
    ref.executescript(CLUSTER_TABLES)
    for row in db.execute(f"""
        SELECT l.* FROM fire_provisional_cluster_links l JOIN ({keys}) k USING (group_key)
        WHERE l.parameter_version = %s
    """, (version, day, version)):
        ref.execute("""
            INSERT INTO clusters (key, pass_key, observed, viirs, eligible, fixed, min_x, min_y, max_x, max_y,
                                  width, utc_event, member_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        """, (row["cluster_key"], row["pass_key"], row["observed_at"].timestamp(), row["viirs_count"],
              row["tree_cover_count"], row["fixed_heat"], row["min_x"], row["min_y"], row["max_x"], row["max_y"],
              reference_key(row["group_key"]), row["cluster_key"]))
    stored = {
        reference_key(row["group_key"]): (
            row["pass_count"], row["viirs_count"], row["tree_cover_count"], row["fixed_heat"],
            row["first_observed_at"].timestamp(), row["last_observed_at"].timestamp(),
            row["extent_m"], row["tier"], row["public_eligible"],
        )
        for row in db.execute(f"""
            SELECT g.* FROM fire_provisional_groups g JOIN ({keys}) k USING (group_key) WHERE g.parameter_version = %s
        """, (version, day, version))
    }
    compare(reference_attributes(ref, params), stored, f"{day} stored group attributes")
    return len(stored)


def stored_day(db, ref, version, day, parameters, meteosat):
    start, end = day_start(day), day_start(day) + DAY
    params = Parameters(**parameters)
    with db.transaction():
        transaction_settings(db, read_only=True)
        fresh = db.execute("""
            SELECT NOT l.needs_link AND l.viirs_revision IS NOT DISTINCT FROM i.revision
                   AND l.coarse_token IS NOT NULL AS ready
            FROM fire_link_days l LEFT JOIN fire_link_input_days i USING (parameter_version, day)
            WHERE (l.parameter_version, l.day) = (%s, %s)
        """, (version, day)).fetchone()
        if not fresh or not fresh["ready"] or db.execute("""
            SELECT 1 FROM fire_pass_clusters
            WHERE parameter_version = %s AND link_observed_at IS NULL AND sealed
              AND input_window && tstzrange(%s, %s, '[)')
            LIMIT 1
        """, (version, start - timedelta(hours=params.maximum_gap_hours), end)).fetchone():
            raise ValueError(f"Run both backfills before validating {day}")
        current = cluster_inputs(db, version, start, end)
        prior = cluster_inputs(db, version, start - timedelta(hours=params.maximum_gap_hours), start, assigned=True)
        reference_clusters(ref, prior, current)
        stored = {
            row["cluster_key"]: (reference_key(row["group_key"]), row["previous_cluster_key"],
                                 row["outcome"], ranked(row["candidate_group_keys"]))
            for row in db.execute("""
                SELECT * FROM fire_provisional_cluster_links WHERE (parameter_version, day) = (%s, %s)
            """, (version, day))
        }
        compare(reference_temporal(ref, params), stored, f"{day} stored temporal links")

        threshold, sites = settings(db)
        coarse = list(coarse_inputs(db, day, threshold, meteosat, sites=sites))
        if coarse:
            halo = timedelta(hours=max(params.coarse_match_hours, params.meteosat_match_hours))
            neighbors = cluster_inputs(db, version, min(row[2] for row in coarse) - halo,
                                       max(row[2] for row in coarse) + halo + timedelta(microseconds=1), assigned=True)
        else:
            neighbors = []
        reference_clusters(ref, neighbors)
        ref.executescript("DROP TABLE IF EXISTS features; DROP TABLE IF EXISTS replacements;" + FEATURE_TABLE)
        ref.executemany("INSERT INTO features (key, instrument, observed, footprint) VALUES (?, ?, ?, ?)",
                        ((row.key, row.instrument, row.observed, to_wkb(row.shape)) for row, _, _ in coarse
                         if row.shape is not None))
        expected = reference_coarse(ref, params)
        expected.update((row.key, ("unmatched", None, ())) for row, _, _ in coarse if row.shape is None)
        if meteosat:
            large = {reference_key(key) for key in large_group_keys(db, version, {group for _, group in neighbors})}
            for row, _, _ in coarse:
                outcome, group, candidates = expected[row.key]
                if row.instrument == "SEVIRI" and outcome == "attached" and group not in large:
                    expected[row.key] = ("unmatched", None, candidates)
        stored_coarse = {
            row["observation_key"]: (row["outcome"], reference_key(row["group_key"]), ranked(row["candidate_group_keys"]))
            for row in db.execute("""
                SELECT * FROM fire_provisional_coarse_links WHERE (parameter_version, day) = (%s, %s)
            """, (version, day))
        }
        compare(expected, stored_coarse, f"{day} stored coarse links")
        return len(stored), len(stored_coarse), stored_group_attributes(db, ref, version, day, params)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", action="store_true")
    parser.add_argument("--features", type=Path, help="Compare the production algorithm on a pinned feature export")
    parser.add_argument("--from", dest="start", type=date.fromisoformat)
    parser.add_argument("--to", dest="end", type=date.fromisoformat, help="Exclusive UTC end date")
    args = parser.parse_args()
    if args.fixture and not (args.features or args.start or args.end):
        print(json.dumps(dict(parity="exact", **fixture()), sort_keys=True))
    elif args.fixture or not args.start or not args.end or args.start >= args.end:
        parser.error("Choose --fixture or a nonempty UTC range using --from and --to")
    elif args.features:
        print(json.dumps(dict(parity="exact", **exported_range(args.features, args.start, args.end)), sort_keys=True))
    else:
        version = os.getenv("FIMRA_FIRE_TRACKING_VERSION") or VERSION
        meteosat = os.getenv("FIMRA_LINK_METEOSAT_ENABLED", "").lower() in {"1", "true"}
        with connect() as db, closing(database(":memory:")) as ref:
            params = parameters_for(db, version)
            for day in utc_days(args.start, args.end):
                linked, coarse, groups = stored_day(db, ref, version, day, params, meteosat)
                print(json.dumps(dict(day=day.isoformat(), parity="exact", clusters=linked,
                                      coarse=coarse, touched_groups=groups), sort_keys=True))


if __name__ == "__main__":
    main()
