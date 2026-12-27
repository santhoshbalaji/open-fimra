"""Remove superseded coverage copies from the Fire Map ledger, with an undo file."""

import argparse
import gzip
import json
import math
import os
import subprocess
import time
from collections import Counter, defaultdict
from contextlib import contextmanager, nullcontext
from datetime import datetime
from pathlib import Path
from struct import Struct

import psycopg
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier

from publication_dossier import MAX_HISTORY
from publication_feed_atom import notable_summary
from publication_files import read_json, sync

REVISIONS = "fire_event_revisions"
TABLES = ("fire_event_pass_metrics", "fire_event_products", "fire_event_weather",
          "fire_event_era5_weather", REVISIONS)
FOREIGN_KEYS = {
    REVISIONS: {"fire_events", "fire_event_lineage", *TABLES[1:-1]},
    "fire_event_products": {"fire_event_pass_metrics"},
}
MAGIC = b"FIMRA coverage undo 1\n"
SIZE = Struct("!Q")
RETRY = (psycopg.errors.ForeignKeyViolation, psycopg.errors.LockNotAvailable,
         psycopg.errors.DeadlockDetected, psycopg.errors.QueryCanceled)

# Count history protection against the last extant revisions, including older
# fires whose revision numbers already have holes.
CANDIDATES = f"""
    SELECT r.event_id, r.revision, r.revision >= coalesce(history.oldest, 0) AS history_kept
    FROM public.fire_events e
    CROSS JOIN LATERAL (
        SELECT (
            SELECT h.revision FROM public.fire_event_revisions h
            WHERE h.event_id = e.event_id AND h.revision <= e.current_revision
            ORDER BY h.revision DESC OFFSET %s LIMIT 1
        ) AS oldest
    ) history
    JOIN public.fire_event_revisions r USING (event_id)
    JOIN public.fire_event_revisions n
      ON n.event_id = r.event_id AND n.revision = nullif(r.revision, 2147483647) + 1
    WHERE e.event_id = ANY(%s) AND e.merged_into IS NULL
      AND (r.event_id, r.revision) > (%s, %s)
      AND r.revision < e.current_revision
      AND r.reason = 'coverage' AND n.reason = 'coverage'
      AND r.changed_fields <@ ARRAY['status', 'pass_products']
      AND n.changed_fields <@ ARRAY['status', 'pass_products']
      AND r.recorded_at < %s AND r.sequence < %s AND r.sequence <> ALL(%s)
      AND NOT EXISTS (SELECT FROM public.fire_event_lineage l WHERE l.predecessor_id = e.event_id)
      AND NOT EXISTS (SELECT FROM public.fire_event_lineage l WHERE l.successor_id = e.event_id)
      AND (({notable_summary('r')}) IS NOT TRUE OR EXISTS (
          SELECT FROM public.fire_event_revisions earlier
          WHERE earlier.event_id = e.event_id AND earlier.revision < r.revision AND {notable_summary('earlier')}
      ))
    ORDER BY r.event_id, r.revision
    LIMIT %s
"""


def settings(db, *, dry_run=False):
    db.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED" + (" READ ONLY" if dry_run else ""))
    db.execute("""
        SET LOCAL lock_timeout = '500ms';
        SET LOCAL statement_timeout = '15s';
        SET LOCAL transaction_timeout = '20s';
        SET LOCAL search_path = pg_catalog, public;
        SET LOCAL TIME ZONE 'UTC';
        SET LOCAL DateStyle = 'ISO, YMD';
        SET LOCAL IntervalStyle = 'postgres';
        SET LOCAL extra_float_digits = 3;
        SET LOCAL bytea_output = 'hex';
    """)


def schema(db):
    migration = db.execute("""
        SELECT is_applied FROM public.goose_db_version WHERE version_id = 90 ORDER BY id DESC LIMIT 1
    """).fetchone()
    if not migration or not migration["is_applied"]:
        raise ValueError("Apply migration 00090 before using this script")
    dependencies = {table: set() for table in TABLES}
    for row in db.execute("""
        SELECT parent.relname AS parent, child.relname AS child, child.relnamespace = parent.relnamespace AS same_schema
        FROM pg_constraint c
        JOIN pg_class parent ON parent.oid = c.confrelid
        JOIN pg_class child ON child.oid = c.conrelid
        WHERE c.contype = 'f' AND parent.relnamespace = 'public'::regnamespace AND parent.relname = ANY(%s)
    """, (list(TABLES),)):
        dependencies[row["parent"]].add(row["child"] if row["same_schema"] else "<other schema>")
    if any(children != FOREIGN_KEYS.get(table, set()) for table, children in dependencies.items()):
        raise ValueError(f"Review the foreign keys before pruning or restoring: {dependencies}")

    columns = {table: [] for table in TABLES}
    for row in db.execute("""
        SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attgenerated
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(%s)
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
    """, (list(TABLES),)):
        columns[row["relname"]].append([row["attname"], row["type"], row["attgenerated"]])
    return columns


def publication_state(path):
    try:
        return read_json(path)
    except FileNotFoundError as error:
        raise ValueError(f"Missing publication file {path}") from error


def published_sequences(roots, below):
    protected = defaultdict(set)
    paged = set()
    for root in roots:
        feed = publication_state(root / "events/changes/.feed-state.json")
        if below > int(feed["floor"]):
            raise ValueError(f"--below-sequence exceeds the published feed floor at {root}")
        if below > int(feed["cursor"]) + 1:
            raise ValueError(f"--below-sequence exceeds the published feed cursor + 1 at {root}")
        latest = publication_state(root / "latest.json")["version"]
        state = publication_state(root / "v" / latest / ".state.json")
        latest_catalogue = state.get("event_catalogue")
        catalogues = {feed["catalogue"], *(item["catalogue"] for item in feed["checkpoints"])}
        if latest_catalogue:
            catalogues.add(latest_catalogue)
        for catalogue in sorted(catalogues):
            refs = publication_state(root / "v" / catalogue / "events/.refs.json")
            if catalogue == latest_catalogue:
                if (deferred := refs.get("deferred_sequence")) is not None and below > int(deferred):
                    raise ValueError(f"--below-sequence exceeds the catalogue deferred_sequence at {root}")
                paged.update(refs["current"])
            for event_id, entry in refs["current"].items():
                protected[event_id].add(entry[0])
            for event_id, seq in refs.get("pending", {}).items():
                if seq is not None:
                    protected[event_id].add(seq)
    return protected, paged if roots else None


@contextmanager
def new_archive(path, columns):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as archive:
        archive.write(MAGIC)
        write_frame(archive, columns)
        sync(path.parent)
        yield archive


def write_frame(archive, value):
    data = gzip.compress(json.dumps(value, ensure_ascii=False).encode(), compresslevel=1)
    archive.write(SIZE.pack(len(data)))
    archive.write(data)
    archive.flush()
    os.fsync(archive.fileno())


def read_frames(archive):
    if archive.read(len(MAGIC)) != MAGIC:
        raise ValueError("Invalid coverage undo file")
    end = os.fstat(archive.fileno()).st_size
    while prefix := archive.read(SIZE.size):
        if len(prefix) < SIZE.size or (size := SIZE.unpack(prefix)[0]) > end - archive.tell():
            # An interrupted append cannot have committed its database transaction.
            print("Ignoring an incomplete last undo batch.", flush=True)
            return
        yield json.loads(gzip.decompress(archive.read(size)))


def delete_or_measure(db, candidates, columns, dry_run):
    counts, sizes, saved = Counter(), Counter(), {}
    if not candidates:
        return counts, sizes, saved
    keys = tuple(map(list, zip(*candidates)))
    for table in TABLES:
        target = Identifier("public", table)
        if dry_run:
            row_bytes = SQL(" + ").join(
                SQL("coalesce(pg_column_size({}), 0)::bigint").format(Identifier("t", column))
                for column, _, _ in columns[table]
            )
            query = SQL("""
                SELECT count(*) AS n, coalesce(sum({}), 0)::bigint AS bytes
                FROM {} t JOIN unnest(%s::text[], %s::integer[]) AS k(event_id, revision)
                  ON (t.event_id, t.revision) = (k.event_id, k.revision)
            """).format(row_bytes, target)
            stats = db.execute(query, keys).fetchone()
            counts[table], sizes[table] = stats["n"], stats["bytes"]
        else:
            query = SQL("""
                DELETE FROM {} t USING unnest(%s::text[], %s::integer[]) AS k(event_id, revision)
                WHERE (t.event_id, t.revision) = (k.event_id, k.revision) RETURNING t::text AS record
            """).format(target)
            saved[table] = [row["record"] for row in db.execute(query, keys)]
            counts[table] = len(saved[table])
    if counts[REVISIONS] != len(candidates):
        raise ValueError("A selected revision disappeared; the batch was rolled back")
    return counts, sizes, saved


def restore(db, path, columns, totals):
    with path.open("rb") as archive:
        frames = read_frames(archive)
        if next(frames, None) != columns:
            raise ValueError("The undo file needs the same table schema used when it was written")
        for batch in frames:
            with db.transaction():
                settings(db)
                restored = Counter()
                for table in reversed(TABLES):
                    target = Identifier("public", table)
                    fields = SQL(", ").join(Identifier(name) for name, _, generated in columns[table] if not generated)
                    keys = SQL(", ").join(map(Identifier, ("event_id", "revision", "pass_key")
                                             if table == TABLES[0] else ("event_id", "revision")))
                    sql = SQL("""
                        INSERT INTO {table} ({fields}) OVERRIDING SYSTEM VALUE
                        SELECT {fields} FROM (SELECT (v::{table}).* FROM unnest(%s::text[]) v) source
                        ON CONFLICT ({keys}) DO NOTHING
                    """).format(table=target, fields=fields, keys=keys)
                    restored[table] = db.execute(sql, (batch[table],)).rowcount
                    verify = SQL("""
                        SELECT 1 FROM (SELECT (v::{table}).*, v AS saved FROM unnest(%s::text[]) v) source
                        LEFT JOIN {table} t USING ({keys})
                        WHERE t::text COLLATE "C" IS DISTINCT FROM saved COLLATE "C" LIMIT 1
                    """).format(table=target, keys=keys)
                    if db.execute(verify, (batch[table],)).fetchone():
                        raise ValueError(f"Undo rows differ from existing or restored rows in {table}")
            totals.update(restored)


def batch(db, args, columns, protected, after, revision, limit, archive):
    with db.transaction():
        settings(db, dry_run=args.dry_run)
        comparator = SQL(">=" if revision else ">")
        page = [row["event_id"] for row in db.execute(SQL("""
            SELECT event_id FROM public.fire_events WHERE event_id {} %s ORDER BY event_id LIMIT %s
        """).format(comparator), (after, args.batch_size))]
        if not page:
            return None

        skipped = set()
        ids = page
        if not args.dry_run:
            # A second statement selects revisions with the fire locks held
            # and sees changes committed just before the locks were taken.
            ids = [row["event_id"] for row in db.execute("""
                SELECT event_id FROM public.fire_events WHERE event_id = ANY(%s)
                ORDER BY event_id FOR UPDATE SKIP LOCKED
            """, (page,))]
            skipped = set(page) - set(ids)
            db.execute("SET LOCAL fimra.skip_publication_change = 'on'")
            db.execute("SET LOCAL synchronous_commit = on")

        sequences = [seq for event_id in ids for seq in protected.get(event_id, ())]
        rows = db.execute(CANDIDATES, (
            MAX_HISTORY - 1, ids, after, revision, args.before, args.below_sequence, sequences, limit + 1,
        )).fetchall()
        seen = rows[:limit]
        work = [(r["event_id"], r["revision"]) for r in seen if not r["history_kept"]]
        counts, sizes, saved = delete_or_measure(db, work, columns, args.dry_run)
        if saved:
            write_frame(archive, saved)
        return page, skipped, seen, rows[limit:], counts, sizes


def stop_reason(args):
    if args.stop_file and args.stop_file.exists():
        return "stop file"
    if args.health_url:
        curl = ["curl", "--disable", "--silent", "--output", os.devnull, "--write-out", "%{http_code}",
                "--max-time", str(args.health_timeout), "--", args.health_url]
        try:
            reply = subprocess.run(curl, capture_output=True, timeout=args.health_timeout + 1, check=False)
            healthy = reply.returncode == 0 and 200 <= int(reply.stdout or 0) < 300
        except (OSError, subprocess.TimeoutExpired, ValueError):
            healthy = False
        if not healthy:
            return "health check failed or timed out"
    return None


def prune(db, args, columns, protected, paged, archive, totals, sizes, progress):
    after, revision = args.after_event_id, 0
    skipped_after = None
    while True:
        if reason := stop_reason(args):
            return reason
        limit = args.batch_size
        if args.max_records is not None:
            limit = min(limit, args.max_records - totals[REVISIONS])
            if limit <= 0:
                return "record limit"
        for attempt in range(3):
            try:
                result = batch(db, args, columns, protected, after, revision, limit, archive)
                break
            except RETRY as error:
                if attempt == 2 or (reason := stop_reason(args)):
                    return reason or f"batch rolled back after retries ({error.sqlstate})"
                print(f"Retrying rolled-back batch ({error.sqlstate}).", flush=True)
                time.sleep(args.pause_seconds)
        if result is None:
            return "locked fires remain" if skipped_after is not None else "complete"

        page, skipped, seen, more, counts, measured = result
        totals.update(counts)
        sizes.update(measured)
        progress["history_kept"] += sum(row["history_kept"] for row in seen)
        if paged is not None:
            progress["history_kept_without_page"] += sum(
                row["history_kept"] and row["event_id"] not in paged for row in seen
            )
        if skipped and skipped_after is None:
            first = next(i for i, event_id in enumerate(page) if event_id in skipped)
            skipped_after = page[first - 1] if first else progress["resume_after"]
        if skipped:
            print(f"Skipped {len(skipped)} locked fires.", flush=True)

        if more:
            after, revision = seen[-1]["event_id"], seen[-1]["revision"]
            if after != more[0]["event_id"]:
                revision = 0
            finished = page.index(after) + (not revision)
            checkpoint = page[finished - 1] if finished else progress["resume_after"]
        else:
            after, revision = page[-1], 0
            checkpoint = after
        progress["resume_after"] = checkpoint if skipped_after is None else min(checkpoint, skipped_after)
        if counts[REVISIONS] and not args.dry_run:
            print(f"Committed {counts[REVISIONS]} revisions; resume_after={progress['resume_after']!r}", flush=True)
        if not args.dry_run:
            time.sleep(args.pause_seconds)


def timestamp(value):
    try:
        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is not None:
            return parsed
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use an ISO timestamp with a UTC offset")


def positive_int(value):
    n = int(value)
    if n <= 0:
        raise argparse.ArgumentTypeError("Use a positive integer")
    return n


def seconds(value):
    n = float(value)
    if not math.isfinite(n) or n < 0:
        raise argparse.ArgumentTypeError("Use a finite, nonnegative number of seconds")
    return n


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="count eligible rows and estimate data size (default)")
    mode.add_argument("--apply", action="store_true", help="delete eligible rows and write a new undo file")
    mode.add_argument("--restore", type=Path, metavar="FILE", help="restore rows from an undo file")
    parser.add_argument("--undo-file", type=Path, metavar="FILE", help="new undo file for --apply")
    parser.add_argument("--before", type=timestamp, help="exclusive recorded_at cutoff with UTC offset")
    parser.add_argument("--below-sequence", type=positive_int, help="exclusive sequence cutoff from the published feed")
    parser.add_argument("--publication-root", type=Path, action="append", default=[], help="also protect catalogue references")
    parser.add_argument("--batch-size", type=positive_int, default=1000)
    parser.add_argument("--max-records", type=positive_int, help="stop after this many revisions")
    parser.add_argument("--after-event-id", default="", help="resume after the printed resume_after event ID")
    parser.add_argument("--pause-seconds", type=seconds, default=0.25)
    parser.add_argument("--stop-file", type=Path)
    parser.add_argument("--health-url")
    parser.add_argument("--health-timeout", type=seconds, default=0.5)
    args = parser.parse_args(argv)
    args.dry_run = not (args.apply or args.restore)
    if not args.restore and (args.before is None or args.below_sequence is None):
        parser.error("--before and --below-sequence are required for pruning")
    if args.apply and args.undo_file is None:
        parser.error("--apply requires a new --undo-file")
    if args.health_url and (args.health_timeout == 0 or not args.health_url.startswith(("https://", "http://"))):
        parser.error("--health-url requires an HTTP(S) URL and a positive --health-timeout")
    return args


def run(db, args):
    totals, sizes = Counter(), Counter()
    progress = {"history_kept": 0, "history_kept_without_page": 0, "resume_after": args.after_event_id}
    start = time.monotonic()
    reason = "failed"
    try:
        with db.transaction():
            settings(db, dry_run=True)
            columns = schema(db)
        if args.restore:
            restore(db, args.restore, columns, totals)
            reason = "complete"
        else:
            protected, paged = published_sequences(args.publication_root, args.below_sequence)
            with (nullcontext() if args.dry_run else new_archive(args.undo_file, columns)) as archive:
                reason = prune(db, args, columns, protected, paged, archive, totals, sizes, progress)
    except KeyboardInterrupt:
        reason = "interrupted"
    finally:
        mode = "restore" if args.restore else "dry-run" if args.dry_run else "apply"
        for table in TABLES:
            size = f" estimated_bytes={sizes[table]}" if args.dry_run else ""
            print(f"{table} rows={totals[table]}{size}", flush=True)
        rate = totals[REVISIONS] / max(time.monotonic() - start, 0.001)
        unpaged = progress["history_kept_without_page"] if args.publication_root else "unknown"
        print(f"{mode} {reason}. revisions={totals[REVISIONS]} total_rows={sum(totals.values())} "
              f"revisions_per_second={rate:.1f} history_kept={progress['history_kept']} "
              f"history_kept_without_page={unpaged} "
              f"resume_after={progress['resume_after']!r}", flush=True)
    return reason


def main():
    args = arguments()
    url = os.environ.get("FIMRA_DATABASE_URL")
    if not url:
        raise SystemExit("Set FIMRA_DATABASE_URL explicitly")
    with psycopg.connect(url, autocommit=True, row_factory=dict_row, connect_timeout=10,
                         application_name="fimra-prune-fire-coverage") as db:
        reason = run(db, args)
    return int(reason.startswith("batch rolled back") or reason == "locked fires remain")


if __name__ == "__main__":
    raise SystemExit(main())
