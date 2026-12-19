#!/usr/bin/env python3
"""Back up, test recovery and check the public Fire Map Compose deployment."""

import argparse
import fcntl
import json
import os
import re
import signal
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import uuid4


DEPLOY = Path(__file__).resolve().parents[1]
DUMP_PREFIX = "fire-map-"
DUMP_STAMP = "%Y%m%dT%H%M%S.%fZ"
DUMP_NAME = re.compile(rf"{DUMP_PREFIX}([0-9]{{8}}T[0-9]{{6}}\.[0-9]{{6}}Z)\.dump(?:\.enc)?")
SOURCES = ("firms", "noaa_nodd", "cdse", "lsasaf")


class CheckError(Exception):
    """An error message safe for logs that may leave the host."""


def run(command, step, *, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=None):
    try:
        return subprocess.run(command, stdin=stdin, stdout=stdout, stderr=subprocess.DEVNULL,
                              timeout=timeout, check=True).stdout
    except subprocess.CalledProcessError as error:
        raise CheckError(f"{step} failed (exit {error.returncode})") from None
    except subprocess.TimeoutExpired:
        raise CheckError(f"{step} timed out") from None
    except OSError:
        raise CheckError(f"could not run {step}") from None


def run_pipeline(producer_command, producer_step, consumer_command, consumer_step, *,
                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, drain=False):
    try:
        producer = subprocess.Popen(producer_command, stdin=stdin, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL)
    except OSError:
        raise CheckError(f"could not run {producer_step}") from None
    with producer:
        try:
            with producer.stdout as stream:
                result = run(consumer_command, consumer_step, stdin=stream, stdout=stdout)
                if drain:
                    # pg_restore --list can stop after the table of contents.
                    # Read to EOF so OpenSSL can finish and report its status.
                    while stream.read(1024 * 1024):
                        pass
            status = producer.wait()
            if status != 0:
                raise CheckError(f"{producer_step} failed (exit {status})")
            return result
        finally:
            if producer.poll() is None:
                producer.kill()


def openssl_command(args, *, decrypt=False):
    if args.encrypt_key_file is None:
        raise CheckError("encrypted backup requires --encrypt-key-file")
    mode = ["-d"] if decrypt else []
    return [args.openssl, "enc", *mode, "-aes-256-cbc", "-pbkdf2", "-iter", "200000",
            "-salt", "-pass", f"file:{args.encrypt_key_file}"]


def run_dump_reader(command, step, dump, *, decrypt=None, stdout=subprocess.PIPE):
    if decrypt is None:
        return run(command, step, stdin=dump, stdout=stdout)
    return run_pipeline(decrypt, "decrypt backup", command, step, stdin=dump, stdout=stdout, drain=True)


def compose(args):
    # Let Compose read the password from its env file at service startup. The
    # backup uses it inside the database container, with no host shell expansion.
    return ["docker", "compose", "--project-name", args.project, "--env-file", str(args.env_file),
            "--file", str(DEPLOY / "compose/compose.public.yml")]


def backups(directory):
    dated = []
    for path in directory.glob(f"{DUMP_PREFIX}*.dump*"):
        match = DUMP_NAME.fullmatch(path.name)
        if not match or path.is_symlink() or not path.is_file():
            continue
        try:
            stamp = datetime.strptime(match[1], DUMP_STAMP)
        except ValueError:
            continue
        dated.append((stamp.replace(tzinfo=timezone.utc), path))
    # For identical timestamps, the encrypted name sorts first.
    return sorted(dated, reverse=True)


def prune(dated, keep_daily, keep_weekly):
    daily = {}
    weekly = {}
    for stamp, path in dated:
        daily.setdefault(stamp.date(), path)
        weekly.setdefault(stamp.isocalendar()[:2], path)
    keep = set(list(daily.values())[:keep_daily] + list(weekly.values())[:keep_weekly])
    for _, path in dated:
        if path not in keep:
            path.unlink()


def backup(args):
    directory = args.backup_dir
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = compose(args) + ["exec", "-T", "public-db"]
    dump_command = db + ["sh", "-ec", 'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump '
                         '-h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom']
    encrypted = args.encrypt_key_file is not None
    suffix = ".dump.enc" if encrypted else ".dump"
    with (directory / ".backup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stamp = datetime.now(timezone.utc).strftime(DUMP_STAMP)
        destination = directory / f"{DUMP_PREFIX}{stamp}{suffix}"
        with tempfile.NamedTemporaryFile(dir=directory, prefix=".backup-", suffix=".partial", delete=False) as dump:
            temporary = Path(dump.name)
            try:
                decrypt = None
                if encrypted:
                    run_pipeline(dump_command, "pg_dump", openssl_command(args), "encrypt backup", stdout=dump)
                    decrypt = openssl_command(args, decrypt=True)
                else:
                    run(dump_command, "pg_dump", stdout=dump)
                os.fsync(dump.fileno())
                with temporary.open("rb") as stream:
                    run_dump_reader(db + ["pg_restore", "--list"], "pg_restore --list", stream,
                                    decrypt=decrypt, stdout=subprocess.DEVNULL)
                temporary.replace(destination)
            finally:
                temporary.unlink(missing_ok=True)
        prune(backups(directory), args.keep_daily, args.keep_weekly)
    print(f"backup OK: {destination.name}")


def restore_test(args):
    directory = args.backup_dir
    if not directory.is_dir():
        raise CheckError("backup directory unavailable")
    with (directory / ".backup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        dated = backups(directory)
        if not dated:
            raise CheckError("no completed backup found")
        _, newest = dated[0]
        dump = newest.open("rb")
    with dump:
        restore_dump(args, newest.name, dump)


def restore_dump(args, filename, dump):
    decrypt = openssl_command(args, decrypt=True) if filename.endswith(".enc") else None
    service = run(compose(args) + ["ps", "-q", "public-db"], "find public-db", timeout=15).decode().strip()
    if not re.fullmatch(r"[0-9a-f]{12,64}", service):
        raise CheckError("running public-db container unavailable")
    image = run(["docker", "inspect", "--format", "{{.Image}}", service], "find PostGIS image", timeout=15).decode().strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise CheckError("invalid PostGIS image identifier")

    name = f"fimra-public-restore-{uuid4().hex}"
    db = ["docker", "exec", "-i", name]
    started = False
    try:
        # Use the live service's image, with fresh storage, no network and no live credentials.
        run(["docker", "run", "--detach", "--network", "none", "--name", name,
             "--env", "POSTGRES_HOST_AUTH_METHOD=trust", image],
            "start isolated PostGIS container", timeout=30)
        started = True
        deadline = time.monotonic() + 300
        while True:
            try:
                run(db + ["pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"],
                    "PostGIS readiness", timeout=5)
                break
            except CheckError:
                if time.monotonic() >= deadline:
                    raise CheckError("isolated PostGIS did not become ready") from None
                time.sleep(2)
        # The PostGIS image's init scripts add extensions and the topology and tiger
        # schemas to its default database. Restore into a clean copy of template0
        # so the dump's own CREATE SCHEMA statements do not collide.
        run(db + ["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres",
                  "-c", "CREATE DATABASE fimra_restore TEMPLATE template0"],
            "create restore database", timeout=60)
        run_dump_reader(db + ["pg_restore", "--exit-on-error", "--no-owner", "--no-privileges", "-U", "postgres",
                              "--dbname=fimra_restore"], "restore newest backup", dump, decrypt=decrypt)
        rows = run(db + ["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "fimra_restore",
                         "-c", "SELECT (SELECT count(*) FROM goose_db_version WHERE is_applied AND version_id > 0),"
                         " (SELECT count(*) FROM workspaces), (SELECT count(*) FROM detections),"
                         " (SELECT count(*) FROM detection_enrichment), (SELECT count(*) FROM ingest_runs),"
                         " EXISTS (SELECT FROM pg_extension WHERE extname = 'postgis')::int"],
                   "check restored row counts", timeout=120)
        migrations, workspaces, detections, enriched, imports, postgis = map(int, rows.split(b"|"))
        if migrations == 0 or workspaces != 0 or postgis != 1:
            raise CheckError("restore checks failed: expected migrations, PostGIS and zero workspaces")
    finally:
        # Docker removes the image's anonymous data volume with the container.
        cleanup = ["docker", "rm", "--force", "--volumes", name]
        try:
            run(cleanup, f"remove isolated PostGIS container {name}", timeout=30)
        except CheckError:
            if started:
                raise
    print(f"restore OK: {filename} ({migrations} migrations, {detections} detections, "
          f"{enriched} enrichment rows, {imports} ingest runs, {workspaces} workspaces)")


def age_minutes(stamp, now):
    when = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    if when.tzinfo is None or (when - now).total_seconds() > 300:
        raise ValueError("invalid timestamp")
    return max(0, (now - when).total_seconds() / 60)


def health(args):
    now = datetime.now(timezone.utc)
    command = compose(args) + ["exec", "-T"]
    api = command + ["public-api"]
    failed = []

    def report(label, ok, detail):
        line = f"{'OK' if ok else 'FAIL'} {label}: {detail}"
        if not ok:
            failed.append(line)
        print(line)

    def check(label, probe):
        try:
            ok, detail = probe()
        except CheckError as error:
            report(label, False, str(error))
        except (AttributeError, IndexError, KeyError, OSError, TypeError, ValueError):
            report(label, False, "missing or invalid data")
        else:
            report(label, ok, detail)

    def ready():
        run(api + ["wget", "-qO", "/dev/null", "-T", str(args.timeout), "http://127.0.0.1:8080/readyz"],
            "public-api readiness", timeout=args.timeout)
        return True, "API and database ready"

    def read_json(name):
        return json.loads(run(api + ["cat", f"/published/{name}"], "read publication JSON", timeout=args.timeout))

    pointer = None

    def publication():
        nonlocal pointer
        pointer = read_json("latest.json")
        generated = age_minutes(pointer["generated_at"], now)
        map_age = age_minutes(pointer["map_as_of"], now)
        limit = args.publication_max_age_minutes
        return max(generated, map_age) <= limit, f"pointer {generated:.1f} min, map cutoff {map_age:.1f} min, limit {limit} min"

    def feeds():
        if pointer is None:
            raise CheckError("publication pointer unavailable")
        version = pointer["version"]
        filename = pointer["freshness"]
        # Snapshots older than content addressing used v/<version>/freshness.json;
        # current ones point at o/<first two hex>/<sha256>-freshness.json.
        addressed = re.fullmatch(r"o/([0-9a-f]{2})/\1[0-9a-f]{62}-freshness\.json", filename or "")
        if not re.fullmatch(r"[A-Za-z0-9_-]+", version) or not (addressed or filename == f"v/{version}/freshness.json"):
            raise CheckError("invalid freshness path")
        snapshot = read_json(filename)
        polls = [feed for feed in snapshot["feeds"] if feed["kind"] == "poll"]
        enabled = snapshot.get("enabled_sources", {feed["source"]: True for feed in polls})
        for source in SOURCES:
            if enabled.get(source) is not True:
                report(source, True, "not enabled")
                continue
            records = [feed for feed in polls if feed["source"] == source]

            def source_freshness():
                if not records or any(not feed["last_success_at"] for feed in records):
                    return False, "missing successful poll"
                ages = [age_minutes(feed["last_success_at"], now) for feed in records]
                succeeded = all(feed["status"] == "succeeded" for feed in records)
                status = "succeeded" if succeeded else "unsuccessful"
                limit = args.feed_max_age_minutes
                return succeeded and max(ages) <= limit, f"last polls {status}, oldest success {max(ages):.1f} min, limit {limit} min"

            check(source, source_freshness)
        return True, "freshness file readable"

    def disk(probe):
        result = run(probe, "check disk space", timeout=args.timeout)
        free = int(result.splitlines()[-1].split()[3]) / (1024 * 1024)
        return free >= args.min_free_gib, f"{free:.2f} GiB free, minimum {args.min_free_gib} GiB"

    def recent_backup():
        dated = backups(args.backup_dir)
        if not dated:
            raise CheckError("no completed backup found")
        hours = age_minutes(dated[0][0].isoformat(), now) / 60
        return hours <= args.backup_max_age_hours, f"newest dump {hours:.1f} h old, limit {args.backup_max_age_hours} h"

    check("public-api", ready)
    check("publication", publication)
    check("freshness", feeds)
    check("published disk", lambda: disk(api + ["df", "-Pk", "/published"]))
    check("database disk", lambda: disk(command + ["public-db", "sh", "-ec", 'df -Pk "$PGDATA"']))
    check("backup", recent_backup)

    webhook = os.environ.get("FIMRA_PUBLIC_HEALTH_WEBHOOK_URL")
    if webhook and failed:
        try:
            request = Request(webhook, data=json.dumps({"text": "Open FIMRA Fire Map\n" + "\n".join(failed)}).encode(),
                              headers={"Content-Type": "application/json"}, method="POST")
            with urlopen(request, timeout=10) as response:
                if not 200 <= response.status < 300:
                    raise ValueError("invalid response")
        except (OSError, ValueError):
            print("FAIL webhook: alert delivery failed")
    return int(bool(failed))


def positive(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be greater than zero")
    return number


def nonnegative(value):
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("must be zero or greater")
    return number


def interrupted(signum, _):
    raise SystemExit(128 + signum)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", default="open-fimra-public", help="Compose project name")
    parser.add_argument("--env-file", type=Path, default=DEPLOY.parent / ".env.public", help="public Compose env file")
    parser.add_argument("--backup-dir", type=Path, required=True, help="private directory for completed backups")
    parser.add_argument("--keep-daily", type=nonnegative, default=14, help="daily backups to retain (default: 14)")
    parser.add_argument("--keep-weekly", type=nonnegative, default=8, help="weekly backups to retain (default: 8)")
    parser.add_argument("--encrypt-key-file", type=Path, help="passphrase file for encrypted backups and restore tests")
    parser.add_argument("--openssl", default="openssl", help="OpenSSL executable (default: openssl from PATH)")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("backup", help="take and verify a custom-format PostgreSQL dump")
    commands.add_parser("restore-test", help="restore the newest dump in isolated PostGIS")
    probe = commands.add_parser("health", help="check the running deployment and backups")
    probe.add_argument("--timeout", type=positive, default=os.environ.get("FIMRA_PUBLIC_HEALTH_TIMEOUT_SECONDS", "45"),
                       help="seconds per Docker command (default: 45 or FIMRA_PUBLIC_HEALTH_TIMEOUT_SECONDS)")
    probe.add_argument("--publication-max-age-minutes", type=positive, default=120)
    probe.add_argument("--feed-max-age-minutes", type=positive, default=360)
    probe.add_argument("--min-free-gib", type=positive, default=10)
    probe.add_argument("--backup-max-age-hours", type=positive, default=30)
    args = parser.parse_args()
    if args.action == "backup" and not (args.keep_daily or args.keep_weekly):
        parser.error("at least one retention count must be greater than zero")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupted)
    if args.action != "health" and not args.env_file.is_file():
        print("FAIL: public env file unavailable")
        return 1
    try:
        if args.action == "health":
            return health(args)
        if args.action == "backup":
            backup(args)
        else:
            restore_test(args)
    except CheckError as error:
        print(f"FAIL: {error}")
        return 1
    except (OSError, ValueError):
        print("FAIL: unavailable storage or invalid command output")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
