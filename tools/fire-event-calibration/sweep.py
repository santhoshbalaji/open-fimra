"""Generate candidate rules, isolate screening shards, and compare replay metrics."""

import argparse
from datetime import date, timedelta
from itertools import product
from pathlib import Path

from parameters import config_for, digest, outside_repo, read_json, write_json

GRID = {
    "adjacency_gap_m": (0, 75, 150, 250),
    "near_neighbor_seconds": (60, 120, 240),
    "spread_m_per_hour": (100, 300, 600),
    "cap_radius_m": (1500, 3000, 5000),
    "maximum_gap_hours": (12, 24, 48),
    "coarse_match_margin_m": (200, 400, 800),
}


def candidates(baseline, full=False):
    base = baseline["parameters"]
    if full:
        overrides = (dict(zip(GRID, values)) for values in product(*GRID.values()))
    else:
        overrides = [
            {name: value} for name, values in GRID.items() for value in values if value != base[name]
        ]
        overrides.extend([
            dict(adjacency_gap_m=75, cap_radius_m=1500),
            dict(adjacency_gap_m=75, cap_radius_m=1500, coarse_match_margin_m=200),
            dict(adjacency_gap_m=150, cap_radius_m=5000, maximum_gap_hours=48),
        ])
    rules = [config_for("candidate-" + digest(base | override)[:12], base | override) for override in overrides]
    return sorted({rule["version"]: rule for rule in rules if rule["parameters"] != base}.values(),
                  key=lambda rule: rule["version"])


def shard_manifest(manifest, spec):
    """Select input partitions by UTC feature day and 2° tile, with whole-partition halos."""
    if not spec["cores"]:
        raise ValueError("A shard needs at least one core")
    days_halo, tiles_halo = spec.get("days_halo", 0), spec.get("tiles_halo", 0)
    if not (0 <= days_halo <= 7 and 0 <= tiles_halo <= 2):
        raise ValueError("Shard halo outside the supported range")
    selected = {}
    available = {day["day"]: day for day in manifest["days"]}
    for core in spec["cores"]:
        day, (x, y) = date.fromisoformat(core["day"]), core["tile"]
        if day.isoformat() not in available:
            raise ValueError(f"Shard core day {day} is outside the export")
        tiles = {
            f"tile={x + dx}_{y + dy}"
            for dx, dy in product(range(-tiles_halo, tiles_halo + 1), repeat=2)
        }
        for offset in range(-days_halo, days_halo + 1):
            selected.setdefault((day + timedelta(days=offset)).isoformat(), set()).update(tiles)
    days = []
    for key, tiles in sorted(selected.items()):
        if key not in available:
            continue
        day = available[key]
        files = [entry for entry in day["files"] if entry["path"].split("/")[0] in tiles]
        if files:
            # Per-file hashes still verify parquet input. Only full days have a recorded row count.
            days.append(dict(day, files=files, rows=day["rows"] if len(files) == len(day["files"]) else None))
    if not days:
        raise ValueError("No feature partitions matched the shard")
    selection = {"archive_sha256": manifest["content_sha256"], "spec": spec}
    return dict(manifest, days=days, selection=selection, content_sha256=digest(selection))


def comparison(reports):
    key_fields = ("input_sha256", "tree_cover_threshold", "delivery_scenario")
    first = reports[0]
    if any(report[key] != first[key] for key in key_fields for report in reports):
        raise ValueError("Compare reports with identical input, threshold and delivery scenario")
    variants = []
    for report in reports:
        row = {key: report[key] for key in ("parameter_set", "algorithm", "pass_statistics", "id_churn")}
        row["metrics"] = {
            order: {key: value for key, value in result.items() if key != "review_sample"}
            for order, result in report["metrics"].items()
        }
        for key in ("pass_statistics_by_region_month", "id_churn_by_region_month", "sealed_churn",
                    "sealed_churn_by_region_month", "sealed_batches", "seal_scenario", "identity_revision"):
            if key in report:
                row[key] = report[key]
        variants.append(row)
    return {**{key: first[key] for key in key_fields}, "selection": first.get("selection"), "candidates": variants}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    grid = commands.add_parser("generate")
    grid.add_argument("--features", type=Path, required=True)
    grid.add_argument("--output", type=Path, required=True)
    grid.add_argument("--full-grid", action="store_true")
    compare = commands.add_parser("compare")
    compare.add_argument("--reports", type=Path, required=True)
    compare.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    from cli import workspace
    if args.command == "generate":
        from replay import load_manifest
        baseline = load_manifest(outside_repo(args.features))["configuration"]["parameters"]
        with workspace(args.output) as output:
            for rule in candidates(baseline, args.full_grid):
                write_json(output / f"{rule['version']}.json", rule)
    else:
        paths = sorted(outside_repo(args.reports).glob("*.json"))
        reports = [read_json(path) for path in paths if path.name not in {args.output.name, "identity-ledger.json"}]
        if not reports:
            parser.error("No replay reports found")
        output = outside_repo(args.output)
        with workspace(output.parent):
            write_json(output, comparison(reports))


if __name__ == "__main__":
    main()
