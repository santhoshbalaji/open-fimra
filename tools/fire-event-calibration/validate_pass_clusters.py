"""Compare production pass clusters with the calibration reference."""

import argparse
import os
import sys
from collections import Counter, defaultdict
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import psycopg
from shapely import box, from_wkb, to_wkb, transform

from parameters import Parameters, read_json
from replay import Sample, per_pass
from fire_clusters import (VERSION, connect, context, load_work, results, source_policy,
                           transaction_settings, utc_days)
from tracking_geometry import inverse, projected


def reference_components(items, params):
    by_key = {item["key"]: item for item in items}
    rows = []
    for item in sorted(items, key=lambda row: (row["observed_at"], row["key"])):
        shape = projected(item["footprint"])
        if shape is not None:
            rows.append(dict(key=item["key"], observed=item["observed_at"].timestamp(),
                             footprint=to_wkb(shape), confidence=item["confidence"], fixed=item["fixed_heat"],
                             longitude=item["longitude"], latitude=item["latitude"],
                             state=item["state_lgd_code"], district=item["district_lgd_code"]))
    if rows:
        cfg = Parameters(**params)
        for members, _, shape in per_pass(rows, cfg, Counter(), Sample(1), defaultdict(Counter)):
            yield [by_key[row["key"]] for row in members], shape


def normalized(record):
    columns = list(record)
    columns[7:9] = [value.lower() for value in columns[7:9]]
    for index in (11, 12):
        if hasattr(columns[index], "obj"):
            columns[index] = columns[index].obj
    return tuple(columns)


def expected(ctx, groups, group_pass):
    return {record[1]: (normalized(record), frozenset(members))
            for record, members, _ in results(ctx, groups, group_pass)}


def stored(db, version, selected):
    rows = db.execute("""
        SELECT parameter_version, cluster_key, pass_key, pass_id, pass_method, satellite, input_window,
               encode(ST_AsEWKB(footprint, 'NDR'), 'hex') AS footprint,
               encode(ST_AsEWKB(centroid, 'NDR'), 'hex') AS centroid,
               viirs_count, footprint_methods, frp_by_sensor, tree_cover, fixed_heat,
               state_lgd_code, state_name, district_lgd_code, district_name, sealed, link_observed_at, link_footprint
        FROM fire_pass_clusters WHERE parameter_version = %s AND pass_key = ANY(%s)
    """, (version, sorted(selected))).fetchall()
    members = defaultdict(set)
    for row in db.execute("""
        SELECT m.parameter_version, m.cluster_key, m.root_id, m.root_observed_at, m.detection_id, m.observed_at
        FROM fire_cluster_members m JOIN fire_pass_clusters c USING (parameter_version, cluster_key)
        WHERE c.parameter_version = %s AND c.pass_key = ANY(%s)
    """, (version, sorted(selected))):
        members[row["cluster_key"]].add(tuple(row.values()))
    return {row["cluster_key"]: (normalized(row.values()), frozenset(members[row["cluster_key"]])) for row in rows}


def require_equal(reference, actual, scope):
    missing, extra = reference.keys() - actual.keys(), actual.keys() - reference.keys()
    changed = sum(reference[key] != actual[key] for key in reference.keys() & actual.keys())
    if missing or extra or changed:
        raise ValueError(f"Cluster parity failed for {scope} ({len(missing)} missing, {len(extra)} extra, {changed} changed)")


def validate_day(db, day, version, admin, sources, *, as_of=None):
    with db.transaction():
        transaction_settings(db, read_only=True)
        ctx = context(db, day, version, admin, sources, as_of)
        work = load_work(db, ctx, day, follow_moves=False)
        reference = expected(ctx, work.groups, reference_components)
        require_equal(reference, stored(db, version, work.selected), day)
    return len(reference)


def fixture():
    from types import SimpleNamespace

    params = read_json(Path(__file__).with_name("configs") / "calibration-v1.json")["parameters"]
    at = datetime(2024, 3, 1, tzinfo=UTC)
    ctx = SimpleNamespace(parameters=params, threshold={"tree_cover_threshold": 50}, version=VERSION,
                          seals={}, as_of=at + timedelta(days=1))
    groups = defaultdict(list)

    def pixel(index, footprint, *, pass_key="main", confidence="n", seconds=0, fixed=False):
        observed = at + timedelta(seconds=seconds)
        point = footprint.centroid
        groups[pass_key].append(dict(
            key=f"{index:064x}", id=index, root_id=index, anchor_at=observed, observed_at=observed,
            pass_key=pass_key, pass_method="time", satellite="NOAA-20", longitude=point.x, latitude=point.y,
            footprint=to_wkb(footprint), footprint_method="synthetic", confidence=confidence, fixed_heat=fixed,
            frp_mw=5.0, tree_cover_share=75.0, recorded_forest=False, steady_heat=False, state_lgd_code=1, state_name="Fixture State",
            district_lgd_code=2, district_name="Fixture District",
        ))

    def metric_pixel(index, bounds, **kwargs):
        pixel(index, transform(box(*bounds), inverse, interleaved=False), **kwargs)

    metric_pixel(1, (0, 0, 375, 375))
    metric_pixel(2, (420, 420, 795, 795))  # Diagonal, within 100 m.
    metric_pixel(3, (850, 435, 1650, 1250))  # Shifted and widened swath-edge pixel.
    metric_pixel(4, (1400, 700, 1800, 900))  # Overlap.
    metric_pixel(5, (1740, 650, 1930, 900), confidence="l")  # Attaches to one component.
    metric_pixel(6, (1875, 650, 2110, 900), confidence="l")  # Touches two components.
    metric_pixel(7, (2200, 650, 2470, 900))
    metric_pixel(8, (4000, 650, 4375, 900), confidence="l")
    metric_pixel(9, (0, 0, 375, 375), fixed=True)
    metric_pixel(10, (0, 0, 375, 375), seconds=121)
    pixel(11, box(179.997, 20, 180, 20.003), pass_key="dateline")
    pixel(12, box(-180, 20, -179.997, 20.003), pass_key="dateline")
    return ctx, groups


def validate_fixture():
    from fire_cluster_geometry import components

    ctx, groups = fixture()
    reference = expected(ctx, groups, reference_components)
    actual = expected(ctx, groups, components)
    require_equal(reference, actual, "synthetic fixture")
    actual_groups = {frozenset(row[4] for row in members) for _, members in actual.values()}
    if actual_groups != {frozenset(ids) for ids in ((1, 2, 3, 4, 5), (7,), (9,), (10,), (11, 12))}:
        raise ValueError("Unexpected synthetic fixture membership")
    shape = from_wkb(actual[f"{11:064x}"][0][7])
    if not shape.is_valid or len(shape.geoms) != 2 or shape.area > 0.001:
        raise ValueError("The synthetic dateline footprint did not split into valid polygons")
    return len(reference)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fixture", action="store_true")
    mode.add_argument("--from", type=date.fromisoformat, dest="start")
    parser.add_argument("--to", type=date.fromisoformat, dest="end")
    args = parser.parse_args()
    try:
        if args.fixture:
            if args.end:
                parser.error("--to requires --from")
            print(f"Exact parity on {validate_fixture()} fixture clusters")
        else:
            if args.end is None or args.end <= args.start:
                parser.error("Supply a nonempty UTC date range")
            version = os.getenv("FIMRA_FIRE_TRACKING_VERSION") or VERSION
            admin = os.getenv("FIMRA_ADMIN_SOURCE_VERSION") or None
            with connect() as db:
                for day in utc_days(args.start, args.end):
                    count = validate_day(db, day, version, admin, source_policy())
                    print(f"{day}: exact parity on {count} clusters", flush=True)
    except psycopg.Error as error:
        print(f"Cluster validation database error ({error.sqlstate or type(error).__name__})", file=sys.stderr)
        return 1
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
