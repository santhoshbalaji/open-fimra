"""Synthetic policy, size and checkpoint tests for the static event publisher."""

import base64
import gzip
import hashlib
import json
import os
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from psycopg.sql import Identifier, SQL
from psycopg.types.json import Jsonb
from shapely import Point, Polygon, box
from shapely.geometry import shape

import publish_fire_map as publisher
import test_publish_fire_map as base
from fire_clusters import VERSION
from fire_event_state import allocation
from publication_events import (
    HOME_BYTES, LISTING_BYTES, OUTLINE_BYTES, ID, event_core, event_prefix, id_shards, outline,
)
from publication_files import digest, read_json, sha256
from publish_fire_map import publish
from test_publish_fire_map import (
    MASK, NOW, POLICY, PRIVATE_TOKEN, PRIVATE_VERTEX, database, database_role,
    synthetic_admin_version, threshold,
)

STAMP = NOW - timedelta(hours=8)


def summary(**values):
    return {
        "first_seen": STAMP.isoformat(), "last_seen": STAMP.isoformat(),
        "viirs_count": 6, "tree_cover_count": 3, "tier": "tracked", "stationary_heat": False,
        "lineage_state": "current", "state_name": "Demo State", "district_name": "Demo District",
        "state_lgd_code": 9001, "district_lgd_code": 9101,
        "status": {"key": "fireEvent.seenLastPass", "count": 0, "text": PRIVATE_TOKEN},
        "pass_count_by_sensor": {"VIIRS": 2, "MODIS": 1, "SLSTR": 1, PRIVATE_TOKEN: 7},
        "frp_by_sensor": {
            instrument: [dict(satellite=satellite, source=source, product=product, count=1 if frp else 0,
                              min=frp, max=frp, mean=frp, peak_pass_mw=frp, private=PRIVATE_TOKEN)]
            for instrument, satellite, source, product, frp in [
                ("VIIRS", "NOAA-20", "noaa_nodd", "VIIRS_NOAA20_EFIRE", 8),
                ("MODIS", "Terra", "firms", "MODIS_NRT", 23),
                ("SLSTR", "Sentinel-3A", "cdse", "SLSTR_S3A_FRP", None),
            ]
        },
        "private_admin": {"type": "Point", "coordinates": PRIVATE_VERTEX, "text": PRIVATE_TOKEN},
        **values,
    }


def identity(number):
    return allocation(VERSION, f"synthetic-event-{number}", STAMP)


def resolve(root, pointer, event_id):
    token = event_prefix(event_id)
    for length in range(2, 33, 2):
        shard = read_json(root / pointer["events"]["id_index"] / f"{token[:length]}.json")
        if "split" not in shard:
            key = shard["ids"].get(event_id)
            return root / "v" / key / "events" / event_id / "summary.json" if key else None
    raise AssertionError("ID index did not end in a leaf")


class EventPublicationUnitTests(unittest.TestCase):
    def test_typed_allowlist_and_null_frp(self):
        core = event_core(dict(event_id=identity(1)[0], revision=1, reason="initial", parameter_version=VERSION,
                               summary=summary(state_name={"text": PRIVATE_TOKEN})))
        self.assertIsNone(core["state_name"])
        self.assertNotIn(PRIVATE_TOKEN, str(core))
        self.assertEqual(core["district_lgd_code"], 9101)
        self.assertEqual(core["tree_cover_share"], 0.5)
        self.assertEqual(core["pass_count_by_sensor"], {"VIIRS": 2, "MODIS": 1, "SLSTR": 1})
        self.assertEqual([core["frp_by_sensor"][sensor][0]["peak_pass_mw"] for sensor in ("VIIRS", "MODIS", "SLSTR")],
                         [8, 23, None])

    def test_outline_simplifies_and_preserves_a_hole(self):
        shell = Point(78.12345678, 23.87654321).buffer(0.015, quad_segs=450)
        hole = Point(78.12345678, 23.87654321).buffer(0.003, quad_segs=100)
        data, partial = outline(Polygon(shell.exterior, [hole.exterior]))
        raw = json.loads(data)
        result = shape(raw)
        self.assertFalse(partial)
        self.assertTrue(result.is_valid)
        self.assertEqual(len(result.interiors), 1)
        self.assertLess(len(result.exterior.coords), len(shell.exterior.coords) // 3)
        for ring in raw["coordinates"]:
            self.assertTrue(all(value == round(value, 5) for point in ring for value in point))
        self.assertLessEqual(len(data), OUTLINE_BYTES)

    def test_overfull_prefix_splits_within_lookup_budget(self):
        entries = {}
        for number in range(400):
            key = hashlib.sha256(str(number).encode()).hexdigest()
            token = base64.b32encode(bytes.fromhex("abcd" + key[:28])).decode().rstrip("=")
            event_id = f"IN-2026-{token}"
            self.assertTrue(ID.fullmatch(event_id))
            entries[event_id] = key
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prefix = "v/synthetic/events/id/"
            for name, data in id_shards(entries):
                path = root / "v/synthetic/events" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            self.assertEqual(read_json(root / prefix / "ab.json"), {"split": True})
            self.assertEqual(read_json(root / prefix / "abcd.json"), {"split": True})
            for event_id, key in entries.items():
                self.assertEqual(resolve(root, {"events": {"id_index": prefix}}, event_id).parts[-4], key)
                token = event_prefix(event_id)
                loaded = sum(len(gzip.compress((root / prefix / f"{token[:i]}.json").read_bytes(), mtime=0))
                             for i in (2, 4, 6))
                self.assertLessEqual(loaded, 8_000)


def seed_events(db):
    polygon = box(77.115432109, 22.123456789, 77.125432109, 22.133456789)
    db.execute("""
        INSERT INTO fire_event_footprints VALUES (%s, ST_Multi(ST_GeomFromText(%s, 4326)))
    """, ("1" * 64, polygon.wkt))
    ids, keys = zip(*(identity(number) for number in range(2_005)))
    db.execute("""
        INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
        SELECT id, %s, key, 1 FROM unnest(%s::text[], %s::text[]) AS fixture(id, key)
    """, (VERSION, list(ids), list(keys)))
    db.execute("""
        INSERT INTO fire_event_revisions
            (event_id, revision, summary, footprint_key, changed_fields, reason, input_watermark)
        SELECT id, 1, CASE n
            WHEN 1 THEN %s WHEN 2 THEN %s WHEN 3 THEN %s WHEN 4 THEN %s WHEN 5 THEN %s ELSE %s
        END, %s, ARRAY['initial'], 'initial', %s
        FROM unnest(%s::text[]) WITH ORDINALITY AS fixture(id, n)
    """, (Jsonb(summary(tree_cover_count=2, public_eligible=True)),
          Jsonb(summary(stationary_heat=True)), Jsonb(summary(tier="persistent_stationary_heat")),
          Jsonb(summary(tier="sighting", last_seen=(STAMP + timedelta(hours=1)).isoformat())),
          Jsonb(summary(last_seen=(STAMP - timedelta(days=10)).isoformat(),
                                                        first_seen=(STAMP - timedelta(days=10)).isoformat())),
          Jsonb(summary()), "1" * 64, Jsonb({"private": PRIVATE_TOKEN}), list(ids)))
    # A confirmed cell overlapping an otherwise publishable event is caught
    # even when the ledger predates the fixed-heat review.
    db.execute("""
        INSERT INTO fire_event_footprints
        VALUES (%s, ST_Multi(ST_MakeEnvelope(76.99, 22.99, 77.01, 23.01, 4326)))
    """, ("2" * 64,))
    db.execute("UPDATE fire_event_revisions SET footprint_key = %s WHERE event_id = %s", ("2" * 64, ids[5]))
    return ids


def confirm_heat_site(db):
    db.execute("""
        INSERT INTO fixed_heat_sites (grid_x, grid_y, geom, reference_version, share_method_version,
                                     detector_version, evidence, review_status)
        SELECT cell[1], cell[2], geom, 'india-v1', 'test-method', 'synthetic', '{}', 'confirmed'
        FROM (SELECT geom, fixed_heat_cell(geom) AS cell
              FROM (SELECT ST_SetSRID(ST_Point(77, 23), 4326) AS geom) p) q
    """)


def merge(db, old, target):
    with db.transaction():
        db.execute("""
            INSERT INTO fire_event_revisions (event_id, revision, summary, changed_fields, reason, input_watermark)
            VALUES (%s, 2, '{"lineage_state":"merged"}', ARRAY['lineage'], 'merge', '{}')
        """, (old,))
        db.execute("UPDATE fire_events SET merged_into = %s, current_revision = 2 WHERE event_id = %s", (target, old))


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class EventPublicationIntegrationTests(unittest.TestCase):
    def test_static_catalogue_recovery_and_sizes(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            threshold(db, "event-publication-test")
            if not db.execute("SELECT to_regnamespace('ref_admin') AS ref").fetchone()["ref"]:
                db.execute(Path("/admin.sql").read_text())
            synthetic_admin_version(db, "synthetic-event-admin", "Demo District")
            role, enrichment = (f"test_{job}_{uuid4().hex}" for job in ("publisher", "enrichment"))
            for name in (role, enrichment):
                db.execute(SQL("CREATE ROLE {}").format(Identifier(name)))
                self.addCleanup(base.PublicationIntegration.drop_admin_test_role, name)
            for name in ("admin-runtime-grants", "event-publisher-grants"):
                db.execute(Path(f"/{name}.sql").read_text().replace("fimra_public_publisher", role)
                           .replace("fimra_public_enrichment", enrichment))
            with database_role(db, role):
                self.assertFalse(db.execute("SELECT has_column_privilege('ref_admin.units', 'geom', 'SELECT') AS allowed")
                                 .fetchone()["allowed"])

            def run(cutoff=NOW, **options):
                with database_role(db, role):
                    return publish(db, root, cutoff, MASK, POLICY, keep=2, day_count=1, month_count=1, **options)

            def pointer():
                return read_json(root / "events/latest.json")

            def core(checkpoint, event_id):
                return read_json(resolve(root, checkpoint, event_id))

            def sizes(checkpoint):
                index = root / checkpoint["events"]["id_index"]
                parts = {
                    "pointer": [root / "events/latest.json"],
                    "home": [root / checkpoint["events"]["home"]],
                    "listing": [root / checkpoint["events"]["listing"]],
                    "shards": list(index.glob("*.json")),
                    "summaries": list((root / "v").glob("*/events/IN-*/summary.json")),
                    "outlines": list((root / "v").glob("*/events/IN-*/outline.geojson")),
                }
                for label, files in parts.items():
                    raw = [file.read_bytes() for file in files]
                    wire = [len(gzip.compress(data, compresslevel=5, mtime=0)) for data in raw]
                    print(f"events {label}: {len(files)} files, {sum(map(len, raw))}/{sum(wire)} B total raw/gzip, "
                          f"{max(map(len, raw))}/{max(wire)} B max raw/gzip")
                self.assertLessEqual(parts["home"][0].stat().st_size, HOME_BYTES)
                self.assertLessEqual(parts["listing"][0].stat().st_size, LISTING_BYTES)
                self.assertLessEqual(len(gzip.compress(parts["pointer"][0].read_bytes(), mtime=0)), 6_000)

            confirm_heat_site(db)
            baseline = run()
            original = (root / "latest.json").read_bytes()
            original_files = {file.relative_to(root): sha256(file)
                              for file in (root / "v" / baseline).rglob("*") if file.is_file()}
            with db.transaction():
                ids = seed_events(db)
            self.assertEqual(run(publish_events=False), baseline)
            self.assertEqual((root / "latest.json").read_bytes(), original)
            self.assertTrue(all(sha256(root / file) == checksum for file, checksum in original_files.items()))
            self.assertFalse((root / "events/latest.json").exists())
            self.assertNotIn("fire_events", read_json(root / "v" / baseline / "rights.json")["datasets"])

            run(publish_events=True)
            old = pointer()
            sizes(old)
            sighting, archived, first, second, survivor = ids[3], ids[4], *ids[6:9]
            old_revision = resolve(root, old, first)
            for index in (0, 1, 2, 5):
                self.assertIsNone(resolve(root, old, ids[index]))
            self.assertEqual(core(old, sighting)["tier"], "sighting")
            self.assertEqual(core(old, archived)["id"], archived)
            files = read_json(root / old["events"]["listing"])["items"]
            home_listing = read_json(root / old["events"]["home"])
            home = home_listing["items"]
            self.assertTrue(0 < len(home) <= 24 and home_listing["truncated"])
            self.assertTrue(all(item["tier"] != "sighting" for item in home))
            self.assertEqual(files[0]["id"], sighting)
            self.assertNotIn(archived, {item["id"] for item in files})
            rights = read_json(root / old["rights"])
            self.assertEqual(set(rights["datasets"]["fire_events"]),
                             {"firms", "noaa_nodd", "cdse", "worldcover", "natural_earth", "lgd", "survey_of_india"})
            for version in (root / "v").iterdir():
                event_dir = version / "events"
                if not event_dir.is_dir():
                    continue
                for path in event_dir.rglob("*"):
                    if path.is_file() and not path.name.startswith("."):
                        payload = path.read_bytes()
                        self.assertNotIn(PRIVATE_TOKEN.encode(), payload)
                        for coord in PRIVATE_VERTEX:
                            self.assertNotIn(str(coord).encode(), payload)
            summary_file = resolve(root, old, survivor)
            geometry = summary_file.with_name(core(old, survivor)["footprint"]["file"])
            self.assertTrue(shape(read_json(geometry)).is_valid)
            self.assertEqual(summary_file.parts[-4], digest([
                ["%s/%s" % (survivor, file.name), sha256(file)] for file in (geometry, summary_file)
            ]))

            merge(db, first, second)
            merge(db, second, survivor)
            merge(db, ids[0], survivor)
            original_rename, original_replace = Path.rename, Path.replace

            def before_promotion(path, target):
                if (path / "events").is_dir() and target.parent == root / "v":
                    raise OSError("simulated crash before event promotion")
                return original_rename(path, target)

            later = NOW + timedelta(minutes=5)
            with patch.object(Path, "rename", before_promotion), self.assertRaises(OSError):
                run(later, publish_events=True)
            self.assertEqual(pointer(), old)
            self.assertEqual(core(old, first)["kind"], "event")

            def after_promotion(path, target):
                if target == root / "latest.json":
                    candidate = read_json(path)
                    self.assertEqual(core(candidate, first)["survivor"], survivor)
                    self.assertTrue((root / candidate["rights"]).is_file())
                    raise OSError("simulated crash after event promotion")
                return original_replace(path, target)

            with patch.object(Path, "replace", after_promotion), self.assertRaises(OSError):
                run(later, publish_events=True)
            self.assertEqual(pointer(), old)
            self.assertEqual(core(old, second)["kind"], "event")

            with patch.object(publisher, "prune", side_effect=OSError("simulated crash after pointer swap")):
                with self.assertRaises(OSError):
                    run(later, publish_events=True)
            new = pointer()
            self.assertNotEqual(new, old)
            for alias in (first, second):
                self.assertEqual(core(new, alias), {"schema_version": 1, "kind": "merged", "id": alias,
                                                    "revision": 2, "survivor": survivor})
            self.assertIsNone(resolve(root, new, ids[0]))
            self.assertEqual(resolve(root, new, survivor), summary_file)
            self.assertEqual(core(old, first)["kind"], "event")
            self.assertEqual(run(later, publish_events=True), new["version"])

            run(later + timedelta(minutes=5), publish_events=True)
            self.assertFalse((root / old["events"]["id_index"]).exists())
            self.assertFalse(old_revision.exists())
            self.assertEqual(core(pointer(), first)["survivor"], survivor)
            self.assertEqual(resolve(root, pointer(), survivor), summary_file)
            run(later + timedelta(minutes=10), publish_events=False)
            self.assertFalse((root / "events/latest.json").exists())
