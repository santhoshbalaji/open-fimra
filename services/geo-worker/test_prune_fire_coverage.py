"""Rehearse Fire Map coverage pruning on a migrated worktree database."""

import io
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from shutil import copytree
from threading import Thread
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from psycopg.sql import SQL, Composable, Identifier
from psycopg.types.json import Jsonb

import prune_fire_coverage as pruning
from fire_clusters import VERSION
from fire_event_state import allocation
from publication_events import build_events
from publication_feed import build_feed, previous_release, promote_feed
from publication_files import read_json, write_json
from test_publication_events import MASK, NOW, POLICY, STAMP, resolve, summary

BEFORE = NOW - timedelta(hours=1)
EXTENT = "MULTIPOLYGON(((77.11 22.12,77.12 22.12,77.12 22.13,77.11 22.13,77.11 22.12)))"


@unittest.skipUnless(os.getenv("FIMRA_COVERAGE_PRUNING_TEST") == "1", "requires the owned worktree database")
class CoveragePruningTest(unittest.TestCase):
    def setUp(self):
        self.db = self.enterContext(self.connect())
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.ids = []
        self.footprint = allocation(VERSION, self.id(), STAMP)[1]
        self.db.execute("INSERT INTO fire_event_footprints VALUES (%s, ST_GeomFromText(%s, 4326))",
                        (self.footprint, EXTENT))
        self.addCleanup(self.cleanup_rows)

    def connect(self):
        return psycopg.connect(os.environ["FIMRA_DATABASE_URL"], autocommit=True, row_factory=dict_row)

    def cleanup_rows(self):
        with self.db.transaction():
            for table in ("fire_event_lineage", *pruning.TABLES, "fire_events", "fire_event_publication_changes"):
                where = ("predecessor_id = ANY(%s) OR successor_id = ANY(%s)" if table == "fire_event_lineage"
                         else "event_id = ANY(%s)")
                keys = (self.ids, self.ids) if table == "fire_event_lineage" else (self.ids,)
                self.db.execute(SQL("DELETE FROM {} WHERE ").format(Identifier(table)) + SQL(where), keys)
            self.db.execute("DELETE FROM fire_event_footprints WHERE footprint_key = %s", (self.footprint,))

    def fire(self, stop=12, *, current=None, changes=None, missing=()):
        changes = changes or {}
        event_id, key = allocation(VERSION, self.id() + str(len(self.ids)), STAMP)
        self.ids.append(event_id)
        with self.db.transaction():
            self.db.execute("""
                INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
                VALUES (%s, %s, %s, %s)
            """, (event_id, VERSION, key, current or stop))
            for revision in range(1, stop + 1):
                if revision in missing:
                    continue
                data = {"reason": "initial" if revision == 1 else "coverage", "changed_fields": ["status"],
                        "recorded_at": STAMP + timedelta(minutes=revision), "summary": summary()}
                data.update(changes.get(revision, {}))
                self.db.execute("""
                    INSERT INTO fire_event_revisions (event_id, revision, recorded_at, summary, footprint_key,
                                                      changed_fields, reason, input_watermark)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """, (event_id, revision, data["recorded_at"], Jsonb(data["summary"]), self.footprint,
                      data["changed_fields"], data["reason"], Jsonb({"as_of": data["recorded_at"].isoformat()})))
        return event_id

    def children(self, key, revision):
        self.db.execute("""
            INSERT INTO fire_event_products VALUES (%s, %s, repeat('0', 64), '{}', '[]', %s, NULL)
        """, (key, revision, Jsonb({"items": [None, 'text "λ" \\ (x)', 0.1]})))
        self.db.execute("""
            INSERT INTO fire_event_pass_metrics (event_id, revision, pass_key, observed_at, satellite, viirs_count,
                                                 footprint_methods, footprint)
            VALUES (%s, %s, 'demo key', %s, 'NOAA-20', 2, ARRAY['demo'], ST_GeomFromText(%s, 4326))
        """, (key, revision, STAMP, EXTENT))
        for table in ("fire_event_weather", "fire_event_era5_weather"):
            self.db.execute(SQL("INSERT INTO {} VALUES (%s, %s, %s, %s)").format(Identifier(table)),
                            (key, revision, Jsonb({}), Jsonb({"sample": "fixture"})))

    def revisions(self, key):
        return [row["revision"] for row in self.db.execute("""
            SELECT revision FROM fire_event_revisions WHERE event_id = %s ORDER BY revision
        """, (key,))]

    def sequence(self, key, revision):
        return self.db.execute("SELECT sequence FROM fire_event_revisions WHERE event_id = %s AND revision = %s",
                               (key, revision)).fetchone()["sequence"]

    def high_sequence(self):
        return self.db.execute("SELECT max(sequence) + 1 AS n FROM fire_event_revisions").fetchone()["n"]

    def markers(self):
        return self.db.execute("""
            SELECT event_id, writer::text FROM fire_event_publication_changes WHERE event_id = ANY(%s) ORDER BY event_id
        """, (self.ids,)).fetchall()

    def snapshot(self):
        return {table: self.db.execute(SQL("""
            SELECT encode(record_send(t), 'hex') AS record FROM {} t WHERE event_id = ANY(%s) ORDER BY record
        """).format(Identifier(table)), (self.ids,)).fetchall() for table in pruning.TABLES}

    def run_pruner(self, *flags):
        args = pruning.arguments(["--before", BEFORE.isoformat(), "--below-sequence", str(self.high_sequence()),
                                  "--pause-seconds", "0", *map(str, flags)])
        with redirect_stdout(io.StringIO()) as output:
            reason = pruning.run(self.db, args)
        return reason, output.getvalue()

    def test_selection_keeps_run_ends_and_each_exclusion(self):
        fire = self.fire(24, changes={
            3: {"changed_fields": ["pass_products"]},
            4: {"changed_fields": ["status", "pass_products"]},
            5: {"reason": "correction"},
            6: {"changed_fields": ["footprint"]},
            8: {"changed_fields": ["status", "input"]},
            11: {"recorded_at": BEFORE},
            13: {"recorded_at": NOW},
            15: {"reason": "late_data"},
            16: {"reason": "correction"},
            17: {"reason": "correction"},
        }, missing=(10,))
        merged, predecessor, successor, short = self.fire(), self.fire(), self.fire(), self.fire(6)
        ahead = self.fire(13, current=6)
        sparse_history = self.fire(12, missing=(7, 9, 11))
        self.db.execute("UPDATE fire_events SET merged_into = %s WHERE event_id = %s", (fire, merged))
        self.db.execute("""
            INSERT INTO fire_event_lineage VALUES (%s, 1, %s, %s, 1, %s, 'split')
        """, (predecessor, self.sequence(predecessor, 1), successor, self.sequence(successor, 1)))
        bounded = self.fire()
        cutoff = self.sequence(bounded, 3)

        reason, result = self.run_pruner("--below-sequence", cutoff)
        self.assertEqual(reason, "complete")
        self.assertIn("fire_event_revisions rows=7 estimated_bytes=", result)
        self.assertIn("history_kept=15", result)
        self.assertEqual(len(self.revisions(fire)), 23)

        markers = self.markers()
        reason, _ = self.run_pruner("--apply", "--undo-file", self.root / "undo", "--below-sequence", cutoff)
        self.assertEqual(reason, "complete")
        self.assertEqual(self.markers(), markers)
        self.assertEqual(set(range(1, 25)) - set(self.revisions(fire)), {2, 3, 10, 12, 18})
        for key, count in ((merged, 12), (predecessor, 12), (successor, 12), (short, 6), (ahead, 13)):
            self.assertEqual(len(self.revisions(key)), count)
        self.assertEqual(self.revisions(sparse_history), [1, 4, 5, 6, 8, 10, 12])
        self.assertEqual(set(range(1, 13)) - set(self.revisions(bounded)), {2})

    def test_restore_is_exact_and_partial_tail_is_safe(self):
        key = self.fire()
        self.children(key, 2)
        self.children(key, 12)
        self.db.execute("DELETE FROM fire_event_publication_changes WHERE event_id = %s", (key,))
        initial = self.snapshot()
        path = self.root / "undo"
        markers = self.markers()
        reason, output = self.run_pruner("--apply", "--undo-file", path, "--batch-size", 2)
        self.assertEqual(reason, "complete")
        self.assertIn("revisions=5 total_rows=9", output)
        self.assertEqual(markers, self.markers())
        self.assertEqual(self.revisions(key), [1, 7, 8, 9, 10, 11, 12])
        with path.open("ab") as archive:
            archive.write(pruning.SIZE.pack(30) + b"partial")
        reason, output = self.run_pruner("--restore", path)
        self.assertEqual(reason, "complete")
        self.assertIn("Ignoring an incomplete last undo batch.", output)
        self.assertEqual(initial, self.snapshot())
        self.assertNotEqual(markers, self.markers())
        restored_markers = self.markers()
        self.assertIn("revisions=0 total_rows=0", self.run_pruner("--restore", path)[1])
        self.assertEqual(restored_markers, self.markers())

    def test_failed_commit_leaves_idempotent_undo(self):
        key = self.fire()
        self.children(key, 2)
        before = self.snapshot()
        path = self.root / "undo"
        write_frame = pruning.write_frame

        def crash(archive, value):
            write_frame(archive, value)
            if value[pruning.REVISIONS] and isinstance(value[pruning.REVISIONS][0], str):
                raise RuntimeError("crash before commit")

        markers = self.markers()
        with patch.object(pruning, "write_frame", side_effect=crash), self.assertRaisesRegex(RuntimeError, "crash"):
            self.run_pruner("--apply", "--undo-file", path)
        self.assertEqual(before, self.snapshot())
        self.assertIn("revisions=0 total_rows=0", self.run_pruner("--restore", path)[1])
        self.assertEqual(before, self.snapshot())
        self.assertEqual(markers, self.markers())

    def test_stop_then_resume_after_last_complete_fire(self):
        corrections = {revision: {"reason": "correction"} for revision in range(8, 13)}
        first, second = sorted([self.fire(changes=corrections), self.fire(changes=corrections)])
        stop = self.root / "stop"
        write_frame = pruning.write_frame

        def request_stop(archive, value):
            write_frame(archive, value)
            if value[pruning.REVISIONS] and isinstance(value[pruning.REVISIONS][0], str):
                stop.touch()

        with patch.object(pruning, "write_frame", side_effect=request_stop):
            reason, output = self.run_pruner("--apply", "--undo-file", self.root / "one", "--stop-file", stop,
                                             "--batch-size", 10, "--max-records", 5)
        self.assertEqual(reason, "stop file")
        self.assertIn(f"resume_after={first!r}", output)
        self.assertEqual(len(self.revisions(first)), 7)
        self.assertEqual(len(self.revisions(second)), 12)
        stop.unlink()
        reason, output = self.run_pruner("--apply", "--undo-file", self.root / "two", "--stop-file", stop,
                                         "--after-event-id", first)
        self.assertEqual(reason, "complete")
        self.assertIn("revisions=5 ", output)
        self.assertEqual(len(self.revisions(second)), 7)

    def test_locked_fire_is_deferred_and_run_can_resume(self):
        first, second = sorted([self.fire(), self.fire()])
        with self.connect() as other, other.transaction():
            other.execute("SELECT FROM fire_events WHERE event_id = %s FOR UPDATE", (first,))
            reason, output = self.run_pruner("--apply", "--undo-file", self.root / "one")
        self.assertEqual(reason, "locked fires remain")
        self.assertIn("resume_after=''", output)
        self.assertEqual(len(self.revisions(first)), 12)
        self.assertEqual(len(self.revisions(second)), 7)
        reason, output = self.run_pruner("--apply", "--undo-file", self.root / "two")
        self.assertEqual(reason, "complete")
        self.assertIn("revisions=5 ", output)
        self.assertEqual(len(self.revisions(first)), 7)

    def test_limit_inside_a_fire_resumes_with_every_run_end(self):
        key = self.fire()
        reason, output = self.run_pruner("--apply", "--undo-file", self.root / "one", "--max-records", 2)
        self.assertEqual(reason, "record limit")
        self.assertIn("resume_after=''", output)
        self.assertEqual(self.revisions(key), [1, *range(4, 13)])
        reason, output = self.run_pruner("--apply", "--undo-file", self.root / "two")
        self.assertEqual(reason, "complete")
        self.assertIn("revisions=3 ", output)
        self.assertEqual(self.revisions(key), [1, *range(7, 13)])

    def test_failed_health_check_stops_before_a_batch(self):
        class Busy(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(503)
                self.end_headers()

            def log_message(self, *_):
                pass

        key = self.fire()
        with HTTPServer(("127.0.0.1", 0), Busy) as server:
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
            thread.start()
            try:
                reason, output = self.run_pruner("--apply", "--undo-file", self.root / "undo",
                                                 "--health-url", f"http://127.0.0.1:{server.server_port}")
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(reason, "health check failed or timed out")
        self.assertIn("revisions=0 ", output)
        self.assertEqual(len(self.revisions(key)), 12)

    def test_fk_wins_weather_race_and_batch_retries(self):
        key = self.fire()
        execute = self.db.execute
        raced = False

        with self.connect() as weather:
            def insert_before_revision_delete(query, params=None):
                nonlocal raced
                if (not raced and isinstance(query, Composable)
                        and 'DELETE FROM "public"."fire_event_revisions"' in query.as_string()):
                    raced = True
                    weather.execute("INSERT INTO fire_event_weather VALUES (%s, 2, '{}', '{}')", (key,))
                return execute(query, params)

            with patch.object(self.db, "execute", side_effect=insert_before_revision_delete):
                reason, output = self.run_pruner("--apply", "--undo-file", self.root / "undo")
        self.assertTrue(raced)
        self.assertEqual(reason, "complete")
        self.assertIn("Retrying rolled-back batch (23503)", output)
        self.assertIn("fire_event_weather rows=1", output)
        self.assertIn("fire_event_weather rows=1", self.run_pruner("--restore", self.root / "undo")[1])

    def test_marker_scope_and_foreign_key(self):
        key = self.fire()
        self.children(key, 2)
        self.db.execute("DELETE FROM fire_event_publication_changes WHERE event_id = %s", (key,))
        with self.assertRaises(psycopg.errors.ForeignKeyViolation), self.db.transaction():
            self.db.execute("SET LOCAL fimra.skip_publication_change = 'on'")
            self.db.execute("DELETE FROM fire_event_revisions WHERE event_id = %s AND revision = 2", (key,))
        self.db.execute("DELETE FROM fire_event_era5_weather WHERE event_id = %s AND revision = 2", (key,))
        self.assertEqual(len(self.markers()), 1)
        old = self.markers()
        with self.db.transaction():
            self.db.execute("SET LOCAL fimra.skip_publication_change = 'on'")
            self.db.execute("INSERT INTO fire_event_era5_weather VALUES (%s, 2, '{}', '{}')", (key,))
        self.assertNotEqual(old, self.markers())
        old = self.markers()
        with self.db.transaction():
            self.db.execute("SET LOCAL fimra.skip_publication_change = 'on'")
            self.db.execute("UPDATE fire_event_era5_weather SET summary = '{\"ok\":true}' WHERE event_id = %s", (key,))
        self.assertNotEqual(old, self.markers())

    def test_publisher_bytes_and_first_notable_stay_the_same(self):
        def publish(root, cutoff, mask_version):
            snapshot = root / "v/snapshot/.state.json"
            previous = read_json(snapshot)["event_catalogue"] if snapshot.exists() else None
            (root / ".publisher").mkdir(parents=True, exist_ok=True)
            (root / "events").mkdir(exist_ok=True)
            with self.db.transaction():
                catalogue, pointer, *_ = build_events(self.db, root, cutoff, MASK, [], POLICY, previous,
                                                      event_scope="all", full_scan=True)
                release = build_feed(self.db, root, catalogue, cutoff, MASK, mask_version, [], 1000)
            promote_feed(root, release)
            snapshot.parent.mkdir(exist_ok=True)
            write_json(snapshot, {"event_catalogue": catalogue})
            write_json(root / "latest.json", {"version": "snapshot"})
            return release, pointer

        def output(root, cycle):
            release, pointer = publish(root, *cycle)
            dossier = resolve(root, {"events": pointer}, key)
            self.assertIsNotNone(dossier)
            # The release key hashes the pointer, Atom and private feed state.
            # The pointer and state in turn name the content-addressed batches and checkpoints.
            return (release, dossier.read_bytes(), (root / pointer["listing"]).read_bytes(),
                    (root / "events/changes/summary.atom").read_bytes())

        pruned, unpruned = self.root / "pruned", self.root / "unpruned"
        publish(pruned, NOW, "first policy")
        key = self.fire(changes={1: {"summary": summary(tier="sighting")}})
        publish(pruned, NOW + timedelta(minutes=1), "first policy")
        original = previous_release(pruned)
        publish(pruned, NOW + timedelta(minutes=2), "second policy")
        starting = previous_release(pruned)
        self.assertNotEqual(starting["epoch"], original["epoch"])
        self.assertIn(original["batches"][-1], starting["batches"])
        batch = read_json(pruned / original["head"])
        removed_sequence = self.sequence(key, 3)
        self.assertLess(int(batch["after"]), removed_sequence)
        self.assertLessEqual(removed_sequence, int(batch["through"]))
        self.assertLess(removed_sequence, starting["floor"])
        copytree(pruned, unpruned, symlinks=True)

        self.fire(1)
        next_cycle = (NOW + timedelta(minutes=3), "second policy")
        epoch_cycle = (NOW + timedelta(minutes=4), "third policy")
        expected_next = output(unpruned, next_cycle)
        advanced = previous_release(unpruned)
        self.assertEqual(advanced["epoch"], starting["epoch"])
        self.assertGreater(advanced["cursor"], starting["cursor"])
        self.assertIsNotNone(advanced["head"])
        expected_epoch = output(unpruned, epoch_cycle)
        restarted = previous_release(unpruned)
        self.assertNotEqual(restarted["epoch"], advanced["epoch"])
        self.assertIsNone(restarted["head"])
        self.assertIn(key.encode(), expected_next[-1])
        self.assertIn(key.encode(), expected_epoch[-1])

        reason, _ = self.run_pruner("--apply", "--undo-file", self.root / "undo", "--publication-root", pruned,
                                    "--below-sequence", starting["floor"])
        self.assertEqual(reason, "complete")
        self.assertEqual(self.revisions(key), [1, 2, 7, 8, 9, 10, 11, 12])
        self.assertEqual(expected_next, output(pruned, next_cycle))
        self.assertEqual(expected_epoch, output(pruned, epoch_cycle))

    def publication_files(self):
        root = self.root
        feed = root / "events/changes/.feed-state.json"
        feed.parent.mkdir(parents=True)
        catalogue = root / "v/latest-catalogue/events/.refs.json"
        catalogue.parent.mkdir(parents=True)
        snapshot = root / "v/snapshot/.state.json"
        snapshot.parent.mkdir()
        write_json(root / "latest.json", {"version": "snapshot"})
        write_json(snapshot, {"event_catalogue": "latest-catalogue"})
        return feed, catalogue

    def test_protects_current_and_pending_sequences_in_named_catalogues(self):
        key = self.fire(16)
        feed, latest = self.publication_files()
        floor = self.high_sequence()
        write_json(feed, {"floor": floor, "cursor": floor - 1, "catalogue": "feed-catalogue",
                          "checkpoints": [{"catalogue": "checkpoint-catalogue"}]})
        checkpoint = self.root / "v/checkpoint-catalogue/events/.refs.json"
        for refs, revision in ((latest, 2), (self.root / "v/feed-catalogue/events/.refs.json", 4), (checkpoint, 6)):
            refs.parent.mkdir(parents=True, exist_ok=True)
            write_json(refs, {"current": {key: [self.sequence(key, revision)]},
                              "pending": {key: self.sequence(key, revision + 1), "unsequenced": None}})
        unrelated = self.root / "v/unrelated/events/.refs.json"
        unrelated.parent.mkdir(parents=True)
        unrelated.write_text("invalid JSON", encoding="utf-8")

        saved = checkpoint.rename(checkpoint.with_suffix(".saved"))
        with self.assertRaisesRegex(ValueError, "Missing publication file .*checkpoint-catalogue/events/.refs.json"):
            self.run_pruner("--apply", "--undo-file", self.root / "undo", "--publication-root", self.root)
        saved.rename(checkpoint)
        self.assertFalse((self.root / "undo").exists())
        reason, output = self.run_pruner("--apply", "--undo-file", self.root / "undo", "--publication-root", self.root)
        self.assertEqual(reason, "complete")
        self.assertIn("history_kept=5 history_kept_without_page=0", output)
        self.assertEqual(self.revisions(key), [*range(1, 8), *range(11, 17)])

    def test_refuses_cutoff_above_any_publication_bound(self):
        self.fire()
        feed, refs = self.publication_files()
        below = self.high_sequence()
        cases = (("feed floor", below - 1, below - 1, None),
                 (r"feed cursor \+ 1", below, below - 2, None),
                 ("catalogue deferred_sequence", below, below - 1, below - 1))
        for message, floor, cursor, deferred in cases:
            with self.subTest(bound=message):
                write_json(feed, {"floor": floor, "cursor": cursor, "catalogue": "latest-catalogue", "checkpoints": []})
                write_json(refs, {"current": {}, "deferred_sequence": deferred})
                with self.assertRaisesRegex(ValueError, message):
                    self.run_pruner("--dry-run", "--publication-root", self.root)
                self.assertEqual(self.run_pruner("--dry-run", "--publication-root", self.root,
                                                 "--below-sequence", below - 1)[0], "complete")
