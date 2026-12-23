"""Synthetic delivery, retention and Atom coverage for the event feed."""

import gzip
import json
import os
import tempfile
import time
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree as ET

from psycopg.types.json import Jsonb

from fire_clusters import VERSION
from publication_event_inputs import LARGE_ROWS
from publication_events import build_events
from publication_feed import build_feed, promote_feed
from publication_feed_atom import ATOM, NOTICE, PATH as ATOM_PATH
from publication_files import read_json, sha256
from publication_objects import GRACE_SECONDS
from publish_fire_map import prune, publish
from test_publication_events import confirm_heat_site, identity, resolve, summary
from test_publish_fire_map import MASK, NOW, POLICY, PRIVATE_TOKEN, database, insert, threshold

POINTER = "events/changes/latest.json"
FOOTPRINT = "a" * 64
FIXED = "b" * 64
FIELDS = {
    "schema_version", "sequence", "id", "revision", "reason", "recorded_at", "tracking_version",
    "algorithm_version", "sources", "merged_into", "successors", "tombstone", "summary", "detail", "association",
}


def add_event(db, number, stamp, **values):
    event_id, key = identity(number)
    with db.transaction():
        db.execute("""
            INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
            VALUES (%s, %s, %s, 1)
        """, (event_id, VERSION, key))
        add_revision(db, event_id, 1, stamp, "initial", **values)
    return event_id


def add_revision(db, event_id, revision, stamp, reason, *, footprint=FOOTPRINT, redirect=None, data=None):
    with db.transaction():
        sequence = db.execute("""
            INSERT INTO fire_event_revisions
                (event_id, revision, recorded_at, summary, footprint_key, changed_fields, reason, input_watermark)
            VALUES (%s, %s, %s, %s, %s, ARRAY['synthetic'], %s, %s)
            RETURNING sequence
        """, (event_id, revision, stamp, Jsonb(summary() if data is None else data), footprint, reason,
              Jsonb({"algorithm": "fire-event-v1", "private": PRIVATE_TOKEN}))).fetchone()["sequence"]
        db.execute("UPDATE fire_events SET current_revision = %s, merged_into = %s WHERE event_id = %s",
                   (revision, redirect, event_id))
    return sequence


def replay(root, pointer, cursor):
    """Read only public files, using the cursor protocol in the worker guide."""
    assert pointer["epoch"] == cursor["epoch"] and int(cursor["cursor"]) >= int(pointer["floor"])
    after = int(cursor["cursor"])
    batches, paths = [], []
    next_file = pointer["head"]
    while next_file:
        path = root / next_file
        batch = read_json(path)
        assert batch["epoch"] == pointer["epoch"] and batch["schema_version"] == 1
        if int(batch["through"]) <= after:
            break
        files = path, path.with_name(batch["data"])
        entries = [json.loads(line) for line in gzip.decompress(files[1].read_bytes()).splitlines()]
        assert len(entries) == batch["records"] and int(entries[-1]["sequence"]) == int(batch["through"])
        batches.append([row for row in entries if int(row["sequence"]) > after])
        paths.extend(files)
        if int(batch["after"]) <= after:
            break
        next_file = batch["previous"]
    return [row for batch in reversed(batches) for row in batch], paths


def report_size(name, file):
    data = file.read_bytes()
    raw = gzip.decompress(data) if file.suffix == ".gz" else data
    compressed = data if file.suffix == ".gz" else gzip.compress(data, compresslevel=5, mtime=0)
    print(f"event feed {name}: {len(raw)}/{len(compressed)} B raw/gzip")


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class FeedPublicationTests(unittest.TestCase):
    def test_scope_rollover_is_silent_and_tier_upgrade_is_a_ledger_change(self):
        boundary = datetime(2028, 10, 31, 18, 30, tzinfo=UTC)
        old = boundary - timedelta(hours=1)
        data = summary(first_seen=old.isoformat(), last_seen=old.isoformat())
        fixture_ids = [identity(n)[0] for n in (4101, 4102, 4103)]

        def clear_fixture():
            with database() as cleanup, cleanup.transaction():
                cleanup.execute("DELETE FROM fire_event_revisions WHERE event_id = ANY(%s)", (fixture_ids,))
                cleanup.execute("DELETE FROM fire_events WHERE event_id = ANY(%s)", (fixture_ids,))
                cleanup.execute("DELETE FROM fire_event_publication_changes WHERE event_id = ANY(%s)", (fixture_ids,))

        self.addCleanup(clear_fixture)
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            (root / ".publisher").mkdir()
            (root / "events").mkdir()
            db.execute("""
                INSERT INTO fire_event_footprints VALUES (%s, ST_Multi(ST_MakeEnvelope(77.1, 22.1, 77.2, 22.2, 4326)))
                ON CONFLICT DO NOTHING
            """, (FOOTPRINT,))
            fire = add_event(db, 4101, old, data={**data, "tier": "large"})
            add_revision(db, fire, 2, old, "correction", data=data)
            alias = add_event(db, 4102, old, data=data)
            large = add_event(db, 4103, old, data={**data, "tier": "large"})
            add_revision(db, alias, 2, old, "merge", footprint=None, redirect=large,
                         data={"lineage_state": "merged", "merged_into": large})

            def run(stamp, previous=None):
                with db.transaction():
                    db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                    catalogue, pointer, *_ = build_events(db, root, stamp, MASK, [], POLICY, previous,
                                                           event_scope="season-large")
                    promote_feed(root, build_feed(db, root, catalogue, stamp, MASK, POLICY, [], 20_000))
                return catalogue, {"events": pointer}, read_json(root / POINTER)

            catalogue, pages, first = run(old)
            self.assertIsNotNone(resolve(root, pages, fire))
            self.assertEqual(read_json(resolve(root, pages, alias))["survivor"], large)
            crop_candidates = {row["event_id"] for row in db.execute(LARGE_ROWS, (True,))}
            self.assertIn(large, crop_candidates)
            self.assertNotIn(fire, crop_candidates)
            correction = add_revision(db, fire, 3, boundary, "correction", data=data)
            next_day = boundary + timedelta(hours=8)
            catalogue, pages, second = run(next_day, catalogue)
            self.assertIsNone(resolve(root, pages, fire))
            self.assertIsNone(resolve(root, pages, alias))
            self.assertIsNotNone(resolve(root, pages, large))
            self.assertEqual(int(second["cursor"]), correction)
            self.assertEqual(replay(root, second, first)[0], [])
            checkpoint_path = root / second["checkpoints"][-1]["file"]
            checkpoint = read_json(checkpoint_path)
            self.assertTrue(checkpoint["scope_limited"])
            snapshot = checkpoint_path.with_name(checkpoint["agency_events"])
            rows = [json.loads(line) for line in gzip.decompress(snapshot.read_bytes()).splitlines()]
            self.assertTrue({fire, alias}.isdisjoint({row["id"] for row in rows}))
            self.assertIn(large, {row["id"] for row in rows})

            upgrade = add_revision(db, fire, 4, next_day, "late_data", data={**data, "tier": "large"})
            _, pages, latest = run(next_day, catalogue)
            self.assertIsNotNone(resolve(root, pages, fire))
            records, _ = replay(root, latest, second)
            self.assertEqual([(int(row["sequence"]), row["id"], row["tombstone"]) for row in records],
                             [(upgrade, fire, None)])

    def test_feed_cursor_checkpoint_and_atom(self):
        with tempfile.TemporaryDirectory() as temp, database() as db:
            root = Path(temp)
            threshold(db, "feed-test-threshold")
            if not db.execute("SELECT EXISTS (SELECT FROM fixed_heat_sites WHERE review_status = 'confirmed') AS yes"
                              ).fetchone()["yes"]:
                confirm_heat_site(db)
            db.execute("""
                INSERT INTO fire_event_footprints VALUES
                    (%s, ST_Multi(ST_MakeEnvelope(77.1, 22.1, 77.2, 22.2, 4326))),
                    (%s, ST_Multi(ST_MakeEnvelope(76.99, 22.99, 77.01, 23.01, 4326)))
            """, (FOOTPRINT, FIXED))
            base = NOW + timedelta(days=1)
            seen = {"last_seen": (base - timedelta(hours=1)).isoformat(),
                    "first_seen": (base - timedelta(hours=1)).isoformat()}
            notable = summary(**seen, district_name="Demo & Hill")
            large = summary(**seen, tier="large")
            plain = summary(**seen, tier="sighting")
            start = base - timedelta(minutes=20)

            def run(stamp=base, *, enabled=True, mask_version=POLICY, **options):
                # Each cycle uses a new connection, as after a publisher restart.
                with database() as worker:
                    return publish(worker, root, stamp, MASK, mask_version, keep=2, day_count=1, month_count=1,
                                   publish_events=enabled, **options)

            def pointer():
                return read_json(root / POINTER)

            def checkpoint(published):
                return read_json(root / published["checkpoints"][-1]["file"])

            def atom():
                return ET.parse(root / ATOM_PATH).getroot()

            def entry_ids(feed):
                return {entry.findtext(f"{{{ATOM}}}id").split("?id=")[1]: entry
                        for entry in feed.findall(f"{{{ATOM}}}entry")}

            flag_off = run(enabled=False)
            before = {file.relative_to(root): sha256(file) for file in root.rglob("*")
                      if file.is_file() and ".publisher" not in file.parts}
            fire = add_event(db, 4001, start, data=notable)
            alias = add_event(db, 4002, start, data=plain)
            withdrawn = add_event(db, 4003, start, data=plain)
            fixed_heat = add_event(db, 4004, start, data=large, footprint=FIXED)
            stationary = add_event(db, 4005, start, data={**large, "stationary_heat": True})
            low_cover = add_event(db, 4006, start, data={**large, "tree_cover_count": 2})
            self.assertEqual(run(enabled=False), flag_off)
            self.assertEqual({file.relative_to(root): sha256(file) for file in root.rglob("*")
                              if file.is_file() and ".publisher" not in file.parts}, before)
            self.assertFalse((root / POINTER).exists())
            self.assertFalse((root / ATOM_PATH).exists())

            observed = base - timedelta(hours=1)
            db.execute("SELECT ensure_detection_partition(%s)", (observed.date(),))
            original_key = "firms:VIIRS_NOAA20_NRT:synthetic-member"
            excluded_key = "firms:VIIRS_NOAA20_NRT:synthetic-low-tree-cover"
            for key, tree_cover in ((original_key, 72), (excluded_key, 20)):
                detection = insert(db, key, observed, 77.15, 22.15, tree_cover)
                db.execute("""
                    INSERT INTO fire_event_members (parameter_version,root_id,root_at,detection_id,observed_at,event_id)
                    VALUES (%s,%s,%s,%s,%s,%s)
                """, (VERSION, detection, observed, detection, observed, fire))

            run()
            first, atom_first = pointer(), atom()
            self.assertEqual(first["cursor"], first["floor"])
            self.assertIsNone(first["head"])
            initial = checkpoint(first)
            self.assertEqual(initial["cursor"], first["cursor"])
            snapshot = (root / first["checkpoints"][-1]["file"]).with_name(initial["agency_events"])
            rows = {row["id"]: row for row in (json.loads(line) for line in gzip.decompress(snapshot.read_bytes()).splitlines())}
            self.assertIn(fire, rows)
            self.assertIsNotNone(rows[fire]["association"]["location"])
            self.assertEqual(rows[fire]["association"]["source_keys"], [original_key])
            map_pointer = read_json(root / "latest.json")
            point_file = root / map_pointer["agency_observations"]
            self.assertEqual(sha256(point_file), map_pointer["agency_observations_sha256"])
            point_keys = {json.loads(line)["source_key"] for line in gzip.decompress(point_file.read_bytes()).splitlines()}
            self.assertIn(original_key, point_keys)
            self.assertNotIn(excluded_key, point_keys)
            self.assertEqual(atom_first.tag, f"{{{ATOM}}}feed")
            self.assertEqual(set(entry_ids(atom_first)), {fire})
            self.assertEqual(entry_ids(atom_first)[fire].findtext(f"{{{ATOM}}}title"),
                             "New tracked fire in Demo & Hill district")
            for element in ("id", "title", "updated", "author", "link"):
                self.assertIsNotNone(atom_first.find(f"{{{ATOM}}}{element}"))
            self.assertIn(NOTICE, atom_first.findtext(f"{{{ATOM}}}subtitle"))

            later = base + timedelta(minutes=5)
            correction = add_revision(db, fire, 2, later, "correction", data=notable)
            coverage = add_revision(db, fire, 3, later, "coverage", data=notable)
            merge = add_revision(db, alias, 2, later, "merge", footprint=None, redirect=fire,
                                 data={"lineage_state": "merged", "merged_into": fire})
            remove = add_revision(db, withdrawn, 2, later, "correction", footprint=None,
                                  data={"lineage_state": "withdrawn"})
            headline = add_event(db, 4007, later, data=large)
            suppressed = add_event(db, 4008, later, footprint=FIXED, data=large)
            with patch("publication_feed.BATCH_ROWS", 2):
                original_replace = Path.replace

                def stop_before_cutover(path, target):
                    if target == root / ".publisher/event-feed":
                        raise OSError("synthetic feed cutover interruption")
                    return original_replace(path, target)

                with patch.object(Path, "replace", stop_before_cutover), self.assertRaises(OSError):
                    run(later)
                self.assertEqual(pointer(), first)
                run(later)
            second = pointer()
            self.assertEqual(first["epoch"], second["epoch"])
            self.assertGreater(int(second["cursor"]), int(second["floor"]))
            run(later)
            self.assertEqual(second, pointer())
            records, paths = replay(root, second, first)
            self.assertEqual([int(change["sequence"]) for change in records[:4]], [correction, coverage, merge, remove])
            self.assertEqual(len(paths), 6)
            self.assertEqual([change["reason"] for change in records],
                             ["correction", "coverage", "merge", "correction", "initial"])
            self.assertEqual({change["id"] for change in records}, {fire, alias, withdrawn, headline})
            self.assertTrue({fixed_heat, stationary, low_cover, suppressed}.isdisjoint(entry_ids(atom())))
            self.assertEqual(set(entry_ids(atom())), {fire, headline})
            report_size("Atom", root / ATOM_PATH)

            applied = {}
            for change in records + replay(root, second, first)[0]:
                self.assertEqual(set(change), FIELDS)
                self.assertNotIn(PRIVATE_TOKEN, str(change))
                self.assertEqual(change["schema_version"], 1)
                detail = read_json(root / change["detail"])
                self.assertEqual((detail["id"], detail["revision"]), (change["id"], change["revision"]))
                if int(change["sequence"]) > int(applied.get(change["id"], {"sequence": "0"})["sequence"]):
                    applied[change["id"]] = change
            self.assertEqual(applied[fire]["revision"], 3)
            self.assertEqual(applied[fire]["sources"], ["firms", "noaa_nodd", "cdse"])
            self.assertEqual(applied[alias]["merged_into"], fire)
            self.assertEqual(applied[alias]["tombstone"], "merged")
            self.assertIsNone(applied[alias]["summary"])
            self.assertEqual(applied[withdrawn]["tombstone"], "withdrawn")
            for event_id, entry in entry_ids(atom()).items():
                for element in ("id", "title", "updated", "summary", "link"):
                    self.assertIsNotNone(entry.find(f"{{{ATOM}}}{element}"))
                page, link = entry.findall(f"{{{ATOM}}}link")
                self.assertEqual((page.get("rel"), page.get("type")), ("alternate", "text/html"))
                self.assertEqual(page.get("href"), entry.findtext(f"{{{ATOM}}}id"))
                href = link.get("href")
                self.assertEqual(link.get("rel"), "related")
                self.assertEqual(link.get("type"), "application/json")
                self.assertEqual(href, "https://data.fimra.cloud/published/" + applied[event_id]["detail"])
                self.assertIn("dossier", read_json(root / applied[event_id]["detail"]))
                datetime.fromisoformat(entry.findtext(f"{{{ATOM}}}updated"))
            self.assertEqual(entry_ids(atom())[fire].findtext(f"{{{ATOM}}}id"),
                             entry_ids(atom_first)[fire].findtext(f"{{{ATOM}}}id"))
            self.assertNotIn("alert", (root / ATOM_PATH).read_text().lower())

            # A client can commit a partial batch cursor, and old details
            # survive ordinary map pruning and an intervening daily checkpoint.
            self.assertEqual(replay(root, second, {**first, "cursor": str(merge)})[0], records[3:])
            tomorrow = later + timedelta(days=1)
            split = add_revision(db, fire, 4, tomorrow, "split", data=notable)
            db.execute("INSERT INTO fire_event_lineage VALUES (%s, 3, %s, %s, 4, %s, 'split')",
                       (fire, coverage, fire, split))
            run(tomorrow)
            third = pointer()
            self.assertEqual(len(third["checkpoints"]), 2)
            split_records, _ = replay(root, third, second)
            self.assertEqual(split_records[0]["successors"], [fire])
            self.assertEqual(replay(root, third, first)[0], records + split_records)
            self.assertTrue((root / records[0]["detail"]).is_file())

            still_retained = later + timedelta(days=30)
            run(still_retained)
            self.assertEqual(replay(root, pointer(), first)[0], records + split_records)
            report_size("pointer", root / POINTER)
            report_size("batch metadata", paths[0])
            report_size("batch payload", paths[1])
            report_size("checkpoint", root / third["checkpoints"][-1]["file"])

            after_retention = tomorrow + timedelta(days=33)
            run(after_retention)
            latest = pointer()
            self.assertGreater(int(latest["floor"]), int(first["cursor"]))
            self.assertTrue(all(path.exists() for path in paths))
            now = time.time()
            for elapsed in (GRACE_SECONDS + 1, 2 * GRACE_SECONDS + 2):
                with patch("publish_fire_map.time.time", return_value=now + elapsed):
                    prune(root, read_json(root / "latest.json")["version"], 2)
            self.assertTrue(all(not path.exists() for path in paths))
            self.assertFalse((root / records[0]["detail"]).exists())
            recovery = checkpoint(latest)
            index_pointer = {"events": {"id_index": recovery["id_index"]}}
            self.assertEqual(read_json(resolve(root, index_pointer, alias))["survivor"], fire)
            self.assertIsNone(resolve(root, index_pointer, withdrawn))
            self.assertEqual(read_json(resolve(root, index_pointer, fire))["revision"], 4)
            self.assertEqual(replay(root, latest, recovery)[0], [])

            newest = add_revision(db, fire, 5, after_retention, "late_data", data=notable)
            run(after_retention + timedelta(minutes=5))
            self.assertEqual([int(row["sequence"]) for row in replay(root, pointer(), recovery)[0]], [newest])

            run(after_retention + timedelta(minutes=10), enabled=False)
            self.assertFalse((root / POINTER).exists())
            self.assertFalse((root / ATOM_PATH).exists())
            run(after_retention + timedelta(minutes=15))
            self.assertEqual(pointer()["epoch"], recovery["epoch"])
            self.assertEqual([int(row["sequence"]) for row in replay(root, pointer(), recovery)[0]], [newest])

            run(after_retention + timedelta(minutes=20), mask_version="fixture-cutover")
            self.assertNotEqual(pointer()["epoch"], recovery["epoch"])
            self.assertEqual(checkpoint(pointer())["epoch"], pointer()["epoch"])

            # The older ledger revision is queued behind a more recent fire.
            # Even after both dossiers are live, feed catch-up stays bounded.
            before_rebuild = pointer()
            now = after_retention + timedelta(minutes=25)
            earlier, later_fire = [add_event(db, number, now, data={**notable,
                                  "first_seen": (now - timedelta(minutes=minutes)).isoformat(),
                                  "last_seen": (now - timedelta(minutes=minutes)).isoformat()})
                                  for number, minutes in ((4009, 2), (4010, 1))]
            run(now, mask_version="fixture-cutover", events_per_cycle=1)
            partial = read_json(root / "latest.json")
            self.assertIsNone(resolve(root, partial, earlier))
            self.assertIsNotNone(resolve(root, partial, later_fire))
            self.assertEqual(pointer()["cursor"], before_rebuild["cursor"])
            self.assertIn(later_fire, entry_ids(atom()))

            run(now + timedelta(minutes=5), mask_version="fixture-cutover", events_per_cycle=1)
            self.assertIsNotNone(resolve(root, read_json(root / "latest.json"), earlier))
            self.assertEqual([row["id"] for row in replay(root, pointer(), before_rebuild)[0]], [earlier])

            run(now + timedelta(minutes=10), mask_version="fixture-cutover", events_per_cycle=1)
            self.assertEqual([row["id"] for row in replay(root, pointer(), before_rebuild)[0]], [earlier, later_fire])

            # The event worker refreshes a coverage revision in place. The feed
            # sends it again under its new sequence, with the new status.
            before_refresh, now = pointer(), now + timedelta(minutes=15)
            seen = {**notable, "last_seen": (now - timedelta(minutes=30)).isoformat()}
            tail = add_revision(db, later_fire, 2, now, "coverage", data=seen)
            db.execute("INSERT INTO fire_event_products VALUES (%s, 2, repeat('a', 64), '{}', '[]', '{}')", (later_fire,))
            run(now, mask_version="fixture-cutover")
            with db.transaction():
                refreshed = db.execute("""
                    UPDATE fire_event_revisions SET sequence = DEFAULT, recorded_at = %s,
                        summary = jsonb_set(summary, '{status}', %s)
                    WHERE (event_id, revision) = (%s, 2) RETURNING sequence
                """, (now + timedelta(minutes=4), Jsonb({"key": "firePass.notSeen.other", "count": 7, "text": "synthetic"}),
                      later_fire)).fetchone()["sequence"]
                db.execute("""
                    UPDATE fire_event_products SET input_digest = repeat('b', 64), coverage = %s WHERE event_id = %s
                """, (Jsonb({"delivered_no_detection": 7, "not_seen_passes": [["2026-01-02T07:58Z", "NOAA-20"]]}),
                      later_fire))
            run(now + timedelta(minutes=5), mask_version="fixture-cutover")
            records = replay(root, pointer(), before_refresh)[0]
            self.assertEqual([(int(row["sequence"]), row["id"], row["revision"], row["reason"]) for row in records],
                             [(tail, later_fire, 2, "coverage"), (refreshed, later_fire, 2, "coverage")])
            self.assertEqual(records[1]["summary"]["status"]["count"], 7)
            self.assertEqual(read_json(root / records[1]["detail"])["dossier"]["coverage"]["not_seen_passes"],
                             [["2026-01-02T07:58:00Z", "NOAA-20"]])
            listed = read_json(root / read_json(root / "latest.json")["events"]["home"])
            self.assertIn(later_fire, str(listed))
