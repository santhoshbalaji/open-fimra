"""Export installation observations and replay calibration candidates offline."""

import argparse
import os
import resource
import sqlite3
import sys
from contextlib import closing, contextmanager
from datetime import UTC, date, datetime
from fcntl import LOCK_EX, LOCK_NB, flock
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread

import psycopg
import pyarrow as pa

from feature_export import export_features
from parameters import config_for, outside_repo, read_json, write_json
from replay import database, load_manifest, replay


def integer(minimum, maximum):
    def parse(value):
        number = int(value)
        if not minimum <= number <= maximum:
            raise argparse.ArgumentTypeError(f"Value must be between {minimum} and {maximum}")
        return number
    return parse


def instant(value):
    when = datetime.fromisoformat(value)
    if when.tzinfo is None:
        raise argparse.ArgumentTypeError("The watermark needs a UTC offset")
    return when.astimezone(UTC)


@contextmanager
def workspace(path):
    path = outside_repo(path)
    os.umask(0o077)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (path / ".run.lock").open("a") as lock:
        try:
            flock(lock, LOCK_EX | LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Another calibration process is using this directory") from error
        yield path


@contextmanager
def memory_budget(mib):
    stopped = Event()
    unit = 1 if sys.platform == "darwin" else 1024

    def guard():
        while not stopped.wait(0.2):
            if resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * unit > mib * 1024**2:
                os.write(2, b"Calibration exceeded its memory budget. Lower the batch or pass limit.\n")
                os._exit(71)

    thread = Thread(target=guard, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stopped.set()
        thread.join()


def run_export(args):
    if args.start >= args.end:
        raise ValueError("Export needs a nonempty UTC range")
    url = os.environ.get("FIMRA_DATABASE_URL")
    version = os.environ.get("FIMRA_FIRE_TRACKING_VERSION")
    if not url or not version:
        raise ValueError("Set FIMRA_DATABASE_URL and FIMRA_FIRE_TRACKING_VERSION")
    with workspace(args.output) as path:
        result = export_features(url, path, args.start, args.end, version, os.environ.get("FIMRA_ADMIN_SOURCE_VERSION") or None,
                                 args.page_size, args.watermark)
    print(f"Exported {sum(day['rows'] for day in result['days']):,} observations through watermark {result['input_watermark']}")
    print(f"Feature hash {result['content_sha256']}")


def run_replay(args):
    features = outside_repo(args.features)
    manifest = load_manifest(features)
    configs = [manifest["configuration"]["parameters"]]
    paths = sorted(args.config_dir.glob("*.json")) if args.config_dir else []
    if args.config_dir and not paths:
        raise ValueError("The candidate directory contains no JSON parameter sets")
    for path in paths:
        candidate = read_json(path)
        configs.append(config_for(candidate["version"], candidate["parameters"]))
    if len({item["version"] for item in configs}) != len(configs):
        raise ValueError("Each candidate needs a distinct parameter version")
    if not args.arrival and (args.delay_every or args.replace_every):
        raise ValueError("Delay and replacement injections require --arrival")
    with workspace(args.output) as output:
        if output == features or output.is_relative_to(features) or features.is_relative_to(output):
            raise ValueError("Use separate output directories for features and replay")
        with TemporaryDirectory(prefix="scratch-", dir=output) as scratch:
            os.environ["SQLITE_TMPDIR"] = scratch
            with closing(database(Path(scratch) / "calibration.sqlite")) as db:
                for result in replay(
                    features, manifest, db, configs, args.arrival, args.delay_every, args.delay_hours,
                    args.replace_every, args.replacement_hours, args.max_pass_rows, args.sample_size
                ):
                    version = result["parameter_set"]["version"]
                    write_json(output / f"{version}.json", result)
                    print(f"Replayed {version} into {output / f'{version}.json'}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--memory-mib", type=integer(512, 4096), default=2048)
    commands = parser.add_subparsers(dest="mode", required=True)
    export = commands.add_parser("export")
    export.add_argument("--output", required=True, type=Path)
    export.add_argument("--from", required=True, dest="start", type=date.fromisoformat)
    export.add_argument("--to", required=True, dest="end", type=date.fromisoformat)
    export.add_argument("--watermark", type=instant)
    export.add_argument("--page-size", type=integer(1, 16384), default=4096)
    run = commands.add_parser("replay")
    run.add_argument("--features", required=True, type=Path)
    run.add_argument("--output", required=True, type=Path)
    run.add_argument("--config-dir", type=Path)
    run.add_argument("--arrival", action="store_true")
    run.add_argument("--delay-every", type=integer(0, 1000000), default=0)
    run.add_argument("--delay-hours", type=integer(1, 168), default=12)
    run.add_argument("--replace-every", type=integer(0, 1000000), default=0)
    run.add_argument("--replacement-hours", type=integer(1, 168), default=24)
    run.add_argument("--max-pass-rows", type=integer(1, 100000), default=25000)
    run.add_argument("--sample-size", type=integer(1, 500), default=400)
    args = parser.parse_args()
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    try:
        with memory_budget(args.memory_mib):
            (run_export if args.mode == "export" else run_replay)(args)
    except psycopg.Error as error:
        # Never print a DSN or libpq connection diagnostics.
        print(f"Calibration database error ({error.sqlstate or type(error).__name__})", file=sys.stderr)
        return 1
    except (ValueError, TypeError, KeyError, OSError, sqlite3.Error) as error:
        print(f"Calibration failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
