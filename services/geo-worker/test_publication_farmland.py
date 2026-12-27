"""Synthetic tests of the rule that counts heat mostly on mapped cropland as other land."""

import gzip
import json
import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from itertools import count
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import shapely
from pyproj import Geod

from farmland_report import read_report, text as report_text
from fire_clusters import VERSION as TRACKING
from pixel_footprints import FOOTPRINT_VERSION, pixel_footprint
from publication_farmland import NOTHING, VERSION, moved_hotspots
from publication_files import read_json, sha256
from publication_formats import parquet_rows
from publication_months import Months
from publication_rows import settings
from publish_fire_map import publish
from steady_heat import CELL_METRES, GRID, SteadyPlaces
from test_publication_events import resolve, summary
from test_publication_feed import POINTER, add_event, add_revision, replay
from test_publish_fire_map import MASK, POLICY, classify, database, insert, link, threshold

LAND = "synthetic-land-v1"
SP, MODIS = "VIIRS_NOAA20_SP", "MODIS_NRT"
# The two last days of March and the first of April 2024 are inside one season.
PASS = datetime(2024, 3, 31, 20, tzinfo=UTC)
LON, LAT = 77.31234, 21.41234
WGS84 = Geod(ellps="WGS84")


def east(metres, lon=LON, lat=LAT):
    return WGS84.fwd(lon, lat, 90, metres)[:2]


class Heat:
    """Add synthetic hotspots with stored land data."""

    def __init__(self, db):
        self.db, self.names, self.fires = db, count(), []

    def land(self, point, stamp, crop, mapped=1.0, version=LAND, footprint=FOOTPRINT_VERSION):
        self.db.execute("""
            INSERT INTO detection_crop_share VALUES (%s, %s, %s, %s, %s, %s)
            ON CONFLICT (detection_id, observed_at) DO UPDATE SET crop_share = excluded.crop_share
        """, (point, stamp, version, footprint, crop, mapped))

    def forest(self, point, stamp):
        self.db.execute("INSERT INTO detection_recorded_forest VALUES (%s, %s, 'forest-v1')", (point, stamp))

    def spot(self, position=(LON, LAT), stamp=PASS, *, tree=10, crop=None, mapped=1.0, forest=True, name=None, **row):
        point = insert(self.db, name or f"farm-{next(self.names)}", stamp, *position, tree, **row)
        shape, method = pixel_footprint(*position, "VIIRS", SP, 400, 380, 12)
        self.db.execute("""
            UPDATE detection_enrichment SET generated_footprint = ST_GeomFromWKB(%s, 4326), footprint_method = %s,
                   footprint_version = %s WHERE (detection_id, observed_at) = (%s, %s)
        """, (shapely.to_wkb(shape), method, FOOTPRINT_VERSION, point, stamp))
        if row.get("product") == MODIS:
            self.db.execute("UPDATE detections SET instrument = 'MODIS' WHERE id = %s", (point,))
        if forest:
            self.forest(point, stamp)
        if crop is not None:
            self.land(point, stamp, crop, mapped)
        return point

    def field(self, position=(LON, LAT), stamp=PASS, **values):
        return self.spot(position, stamp, **{"crop": .9, **values})

    def tree(self, position, stamp=PASS, **values):
        return self.spot(position, stamp, **{"tree": 80, "forest": False, **values})

    def join(self, event_id, *members):
        self.db.cursor().executemany(
            "INSERT INTO fire_event_members VALUES (%s, %s, %s, %s, %s, %s)",
            [(TRACKING, point, stamp, point, stamp, event_id) for point, stamp in members])

    def fire(self, number, *members, tier="tracked", radius=.01, **values):
        """Store a fire with an outline around its hotspots."""
        stamps = [stamp for _, stamp in members]
        lon, lat = shapely.get_coordinates(shapely.from_wkb([bytes(row["geom"]) for row in self.db.execute(
            "SELECT ST_AsBinary(geom) AS geom FROM detections WHERE id = ANY(%s)", ([point for point, _ in members],))])).T
        key = uuid4().hex * 2
        self.db.execute("INSERT INTO fire_event_footprints VALUES (%s, ST_Multi(ST_MakeEnvelope(%s, %s, %s, %s, 4326)))",
                        (key, lon.min() - radius, lat.min() - radius, lon.max() + radius, lat.max() + radius))
        event_id = add_event(self.db, number, max(stamps), footprint=key, data=summary(**{
            "tier": tier, "first_seen": min(stamps).isoformat(), "last_seen": max(stamps).isoformat(),
            "viirs_count": len(members), "tree_cover_count": len(members), **values}))
        self.fires.append(event_id)
        self.join(event_id, *members)
        return event_id


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class FarmlandRuleTests(unittest.TestCase):
    """Check each limit in a transaction that is never committed."""

    def setUp(self):
        self.db = self.enterContext(database())
        self.enterContext(self.db.transaction(force_rollback=True))
        self.db.execute("SET LOCAL TIME ZONE 'UTC'")
        threshold(self.db, f"farmland-{uuid4().hex}")
        for month in ("2024-02-01", "2024-03-01", "2024-04-01"):
            self.db.execute("SELECT ensure_detection_partition(%s)", (month,))
        self.heat = Heat(self.db)

    def moved(self, steady=None, sites=None, reference=LAND):
        active, _ = settings(self.db)
        return moved_hotspots(self.db, active, sites or [], MASK, POLICY, reference, steady)

    def test_share_limits(self):
        def far(number):
            return LON + number * .1, LAT

        moves = [
            self.heat.field(far(0), crop=.65), self.heat.field(far(1), mapped=.99), self.heat.field(far(2), tree=49.9),
            self.heat.field(far(3), crop=.65, mapped=.99, tree=49.9),
        ]
        stays = [
            self.heat.field(far(4), crop=.649), self.heat.field(far(5), mapped=.989), self.heat.field(far(6), tree=50),
            self.heat.spot(far(7)),
        ]
        old_land, old_shape = self.heat.spot(far(8)), self.heat.spot(far(9))
        self.heat.land(old_land, PASS, .9, version="synthetic-land-v0")
        self.heat.land(old_shape, PASS, .9, footprint="old-footprint")
        not_on_map = self.heat.field(far(10), forest=False)
        coarse = self.heat.field(far(-1), product=MODIS)
        outside = self.heat.field((71, 20))
        result = self.moved()
        self.assertEqual(result.hotspots, set(moves))
        self.assertEqual(result.days, {"2024-03-31": sorted(moves)})
        self.assertEqual(result.events, {})
        self.assertTrue({*stays, old_land, old_shape, not_on_map, coarse, outside}.isdisjoint(result.hotspots))
        self.assertEqual(self.moved(reference="synthetic-land-v2"), NOTHING)

    def near(self, metres=500, delay=timedelta(0), **values):
        """Say if a neighbour keeps a field pixel on the map."""
        with self.db.transaction(force_rollback=True):
            field = self.heat.field()
            make = values.pop("make", self.heat.tree)
            sites = values.pop("sites", None)
            neighbour = make(east(metres), PASS + delay, **values)
            result = self.moved(sites=sites and sites(neighbour))
            self.assertNotIn(neighbour, result.hotspots)
            return field not in result.hotspots

    def test_heat_in_tree_cover_close_by_keeps_a_hotspot(self):
        second, day = timedelta(seconds=1), timedelta(hours=24)
        self.assertTrue(self.near())
        self.assertTrue(self.near(1000))
        self.assertFalse(self.near(1001))
        for direction in (-1, 1):
            self.assertTrue(self.near(delay=day * direction))
            self.assertFalse(self.near(delay=(day + second) * direction))
        self.assertTrue(self.near(1000, day))
        self.assertTrue(self.near(tree=50))
        self.assertFalse(self.near(tree=49.9))
        # Recorded forest alone does not keep a field pixel, and the neighbour must be on the map.
        self.assertFalse(self.near(tree=49.9, forest=True))
        self.assertFalse(self.near(product=MODIS))

        def steady_neighbour(*args, **values):
            point = self.heat.tree(*args, **values)
            self.db.execute("INSERT INTO detection_steady_heat VALUES (%s, %s, 'steady-v1')", (point, args[1]))
            return point

        self.assertFalse(self.near(make=steady_neighbour))

        def confirmed(point):
            x, y = self.db.execute("SELECT fixed_heat_cell(geom) AS cell FROM detections WHERE id = %s",
                                   (point,)).fetchone()["cell"]
            return [(x, y)]

        self.assertFalse(self.near(900, sites=confirmed))

    def test_a_fire_moves_whole_or_stays_whole(self):
        def members(offset, *kinds):
            return [(getattr(self.heat, kind)((LON + offset, LAT + number * .003), PASS + timedelta(hours=number)),
                     PASS + timedelta(hours=number)) for number, kind in enumerate(kinds)]

        # The fire crosses a month border, and its size does not matter.
        fields = members(0, "field", "field", "field", "field", "field")
        large = self.heat.fire(5101, *fields, tier="large")
        mixed = members(.2, "field", "field", "spot")
        stays = self.heat.fire(5102, *mixed)
        # A member that is not on the map cannot hold a fire. A tree neighbour of that member can.
        hidden = self.heat.spot((LON + .4, LAT), forest=False)
        beside_hidden = members(.4, "field")
        self.heat.fire(5103, (hidden, PASS), *beside_hidden)
        protected = members(.6, "field")
        far_member = self.heat.spot((LON + .62, LAT), forest=False)
        self.heat.fire(5104, *protected, (far_member, PASS))
        self.heat.tree(east(700, LON + .62))
        # A moved fire beside a kept one stays separate from it.
        neighbour = members(.203, "field")
        self.heat.fire(5105, *neighbour, tier="sighting")
        result = self.moved()
        self.assertEqual(result.hotspots, {point for point, _ in [*fields, *beside_hidden, *neighbour]})
        self.assertEqual(result.days, {
            "2024-03-31": sorted(point for point, stamp in [*fields, *beside_hidden, *neighbour] if stamp.month == 3),
            "2024-04-01": sorted(point for point, stamp in fields if stamp.month == 4)})
        self.assertIn(large, result.events)
        self.assertNotIn(stays, result.events)
        self.assertEqual(len(result.events), 3)

        # An older ID that leads to a moved fire is hidden with it.
        old = self.heat.fire(5106, *members(.8, "tree"))
        self.db.execute("DELETE FROM fire_event_members WHERE event_id = %s", (old,))
        add_revision(self.db, old, 2, PASS, "merge", footprint=None, redirect=large,
                     data={"lineage_state": "merged", "merged_into": large})
        self.assertEqual(self.moved().events[old], 2)

        # One later member in tree cover brings the whole fire back.
        later = PASS + timedelta(days=1)
        self.heat.join(large, (self.heat.tree((LON, LAT + .02), later), later))
        self.assertTrue(self.moved().hotspots.isdisjoint(point for point, _ in fields))

    def test_a_late_standard_copy_decides(self):
        first = self.heat.field()
        fire = self.heat.fire(5111, (first, PASS))
        self.assertEqual(self.moved().hotspots, {first})
        stamp = PASS + timedelta(minutes=2)
        copy = self.heat.spot(east(60), stamp, product=SP)
        link(self.db, copy, stamp, first, PASS)
        # The standard copy stands for the hotspot now, and its cropland is not known yet.
        self.assertEqual(self.moved(), NOTHING)
        self.heat.land(copy, stamp, .7)
        self.assertEqual((self.moved().hotspots, set(self.moved().events)), ({first}, {fire}))
        classify(self.db, copy, stamp, 60)
        self.assertEqual(self.moved(), NOTHING)

    def test_a_copy_can_become_the_root_after_the_fire_was_stored(self):
        first = self.heat.field()
        fire = self.heat.fire(5112, (first, PASS))
        root = self.heat.field(product=SP)
        link(self.db, first, PASS, root, PASS)
        result = self.moved()
        self.assertEqual((result.hotspots, set(result.events)), ({root}, {fire}))

    def test_steady_heat_comes_first(self):
        marked = self.heat.field((LON + .5, LAT))
        self.db.execute("INSERT INTO detection_steady_heat VALUES (%s, %s, 'steady-v1')", (marked, PASS))
        self.heat.fire(5121, (self.heat.field((LON + .3, LAT)), PASS), tier="persistent_stationary_heat",
                       stationary_heat=True)
        self.assertEqual(self.moved(), NOTHING)
        alone, member = self.heat.field(), self.heat.field((LON + .1, LAT))
        fire = self.heat.fire(5122, (member, PASS))
        self.assertEqual(self.moved().hotspots, {alone, member})

        def places(lon):
            x, y = (int(value // CELL_METRES) for value in GRID.transform(lon, LAT))
            return SteadyPlaces([[x + dx, y + dy] for dx in range(-6, 7) for dy in range(-6, 7)])

        self.assertEqual(self.moved(places(LON)).hotspots, {member})
        result = self.moved(places(LON + .1))
        self.assertEqual((result.hotspots, result.events), ({alone}, {}))
        self.assertIn(fire, self.moved().events)


def public_bytes(root):
    """Read each file that the newest map links to, as text where it can hold places."""
    pointer = read_json(root / "latest.json")
    manifest = read_json(root / pointer["manifest"])
    paths = {name: root / info["path"] for name, info in manifest["files"].items()}
    paths["latest"] = root / "latest.json"
    for name in ("directory", "listing", "home", "id_index"):
        paths[f"events/{name}"] = root / pointer["events"][name]
    feed = read_json(root / POINTER)
    paths["atom"] = root / feed["atom"]
    checkpoint = root / feed["checkpoints"][-1]["file"]
    paths["feed checkpoint"] = checkpoint.with_name(read_json(checkpoint)["agency_events"])
    paths.update((f"ogc/{path.relative_to(root / 'ogc')}", path) for path in (root / "ogc").rglob("*") if path.is_file())
    for name, path in paths.items():
        if path.suffix == ".gz":
            yield name, gzip.decompress(path.read_bytes()).decode()
        elif path.suffix in (".geoparquet", ".parquet"):
            yield name, "\n".join(str({k: v for k, v in row.items() if k != "geometry"}) for row in parquet_rows(path))
        elif path.suffix not in (".fgb", ".pmtiles"):
            yield name, path.read_text()


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class FarmlandPublicationTests(unittest.TestCase):
    """Publish with the rule on and off, with committed changes between the snapshots."""

    KEYS = "farm-%"

    def setUp(self):
        self.db = self.enterContext(database())
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.before = self.db.execute("SELECT version FROM fire_map_threshold_setting").fetchone()
        self.addCleanup(self.clean)
        self.threshold = f"farmland-{uuid4().hex}"
        threshold(self.db, self.threshold)
        for month in ("2024-03-01", "2024-04-01"):
            self.db.execute("SELECT ensure_detection_partition(%s)", (month,))
        self.heat = Heat(self.db)
        self.enterContext(patch.dict(os.environ, {"FIMRA_CONTEXT_REFERENCE_VERSION": LAND}))

    def clean(self):
        with database() as db, db.transaction():
            events = self.heat.fires
            keys = [row["footprint_key"] for row in db.execute(
                "SELECT footprint_key FROM fire_event_revisions WHERE event_id = ANY(%s) AND footprint_key IS NOT NULL",
                (events,))]
            for table in ("fire_event_members", "fire_event_revisions", "fire_events", "fire_event_publication_changes"):
                db.execute(f"DELETE FROM {table} WHERE event_id = ANY(%s)", (events,))
            db.execute("DELETE FROM fire_event_footprints WHERE footprint_key = ANY(%s)", (keys,))
            db.execute("""DELETE FROM detection_links l USING detections d
                WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at) AND d.source_key LIKE %s""", (self.KEYS,))
            db.execute("DELETE FROM detections WHERE source_key LIKE %s", (self.KEYS,))
            if self.before:
                db.execute("UPDATE fire_map_threshold_setting SET version = %s", (self.before["version"],))
            else:
                db.execute("DELETE FROM fire_map_threshold_setting")

    def run_map(self, minute, on=True, root=None, **options):
        root = root or self.root
        with database() as worker:
            publish(worker, root, datetime(2024, 4, 1, 12, minute, tzinfo=UTC), MASK, POLICY, day_count=20,
                    month_count=2, publish_events=True, event_scope="season-large", farmland_rule=on,
                    ogc_url="https://example.org/published/ogc", **options)
        return read_json(root / "latest.json")

    def points(self, pointer):
        files = read_json(self.root / pointer["manifest"])["files"]
        return {line.split(",")[0] for name, info in files.items()
                if name.startswith("daily/") and name.endswith("/points.csv")
                for line in (self.root / info["path"]).read_text().splitlines()[1:]}

    def feed(self):
        return read_json(self.root / POINTER)

    def test_the_rule_in_every_public_file(self):
        april = datetime(2024, 4, 1, 6, tzinfo=UTC)
        farm = [((LON, LAT), PASS), ((LON + .003, LAT + .00321), april)]
        ids = [self.heat.field(position, stamp, name=f"farm-secret-{n}") for n, (position, stamp) in enumerate(farm)]
        moved = self.heat.fire(5201, *zip(ids, (stamp for _, stamp in farm)), tier="large")
        lone = self.heat.field((LON + .05, LAT), april, name="farm-secret-lone")
        kept_ids = [self.heat.tree((LON + .2, LAT + .1), april), self.heat.field((LON + .203, LAT + .1), april)]
        kept = self.heat.fire(5203, *((point, april) for point in kept_ids))
        coarse = self.heat.spot((LON + .1, LAT + .1), april, product=MODIS)

        earlier = self.heat.tree((LON + .3, LAT + .3), PASS - timedelta(days=9))

        off = self.run_map(0, on=False)
        everything = {str(point) for point in (*ids, lone, *kept_ids, coarse, earlier)}
        self.assertEqual(self.points(off), everything)
        self.assertIsNotNone(resolve(self.root, off, moved))
        first_feed = self.feed()
        off_files = self.contents(off)
        self.assertNotIn("farmland", json.dumps(read_json(self.root / "v" / off["version"] / ".state.json")))
        self.assertFalse((self.root / ".publisher/farmland.json").exists())
        all_land = self.all_land(off)

        # The report gives the same numbers before the rule is on.
        with database() as worker:
            report = read_report(worker, MASK, POLICY, LAND, cutoff=datetime(2024, 4, 1, 12, 5, tzinfo=UTC),
                                 since=PASS.date() - timedelta(days=2))
        self.assertEqual(report["total"], {"all_land": 6, "old": 6, "new": 3})
        self.assertEqual(report["groups"]["month"], {"2024-04": {"all_land": 6, "old": 6, "new": 3}})
        self.assertEqual(report["groups"]["sensor"]["modis"], {"all_land": 1, "old": 1, "new": 1})
        self.assertEqual(report["moved_hotspots_by_fire"], {"large": 2, "no fire": 1})
        self.assertEqual([fire["id"] for fire in report["moved_fires"]], [moved])
        self.assertEqual(report["fires"]["all_time"]["large"]["old"] - report["fires"]["all_time"]["large"]["new"], 1)
        self.assertEqual(report["not_found_on_map"], 0)
        self.assertIn(moved, report_text(report))
        self.assertNotIn("WARNING", report_text(report))
        # A wrong land reference must not look like a rule that moves nothing.
        with database() as worker:
            report = read_report(worker, MASK, POLICY, "another-land", cutoff=datetime(2024, 4, 1, 12, 5, tzinfo=UTC),
                                 since=PASS.date(), until=datetime(2024, 4, 2).date())
        self.assertEqual((report["crop_shares"], report["total"]["old"], report["total"]["new"]), (0, 6, 6))
        self.assertIn("WARNING: no crop share is stored", report_text(report))

        on = self.run_map(5)
        self.assertEqual(self.points(on), {str(point) for point in (*kept_ids, coarse, earlier)})
        self.assertIsNone(resolve(self.root, on, moved))
        self.assertIsNotNone(resolve(self.root, on, kept))
        self.assertEqual(self.all_land(on), all_land)
        secrets = [str(LON), str(LAT), str(round(LAT + .00321, 5)), str(round(LON + .05, 5)), "farm-secret", *map(str, ids)]
        texts = dict(public_bytes(self.root))
        for name, text in texts.items():
            if name == "changes.ndjson.gz":
                rows = [json.loads(line) for line in text.splitlines()]
                self.assertEqual({row["hotspot_id"]: row["op"] for row in rows},
                                 {str(point): "removed" for point in (*ids, lone)})
                self.assertTrue(all(set(row) == {"op", "hotspot_id"} for row in rows))
                continue
            # The other index has two-digit keys, and a withdrawn record has numbers of its own.
            for secret in secrets if name not in ("feed checkpoint", "events/id_index") else secrets[:5]:
                self.assertNotIn(f'"{secret}"' if secret.isdigit() else secret, text, name)
        self.assertGreater(len([name for name in texts if name.startswith("ogc/")]), 3)
        self.assertIn("65%", texts["rights.json"])
        self.assertIn("65%", texts["daily/2024-03-31/README.txt"])
        self.assertIn("65%", texts["monthly/2024-03/README.txt"])
        other_days = [name for name in texts if name.endswith("README.txt") and "2024-03-2" in name]
        self.assertTrue(other_days)
        self.assertTrue(all("65%" not in texts[name] for name in other_days))
        # A client with the older epoch starts again, and the checkpoint withdraws the fire.
        self.assertNotEqual(self.feed()["epoch"], first_feed["epoch"])
        rows = {row["id"]: row for row in map(json.loads, texts["feed checkpoint"].splitlines())}
        self.assertEqual(rows[moved]["tombstone"], "withdrawn")
        self.assertNotIn("tombstone", rows[kept])

        # The same data give the same map, from the saved decisions.
        with patch("publication_farmland.judge", side_effect=AssertionError("nothing changed")):
            self.assertEqual(self.contents(self.run_map(6)), self.contents(on))

        # A neighbour in tree cover arrives later. The fire comes back with its ID and page.
        # The client needs a rising sequence number. It comes from a fire that has no page.
        start = self.feed()
        arrival = PASS - timedelta(hours=20)
        neighbour = self.heat.tree(east(600), arrival)
        back = self.run_map(10)
        self.assertEqual(self.points(back), everything - {str(lone)} | {str(neighbour)})
        self.assertIsNotNone(resolve(self.root, back, moved))
        self.assertEqual(self.feed()["cursor"], start["cursor"])
        unseen = self.heat.spot((LON + .4, LAT + .4), april, forest=False)
        self.heat.fire(5209, (unseen, april), tree_cover_count=0)
        add_revision(self.db, kept, 2, april, "coverage", data=summary(last_seen=april.isoformat()), footprint=self.outline(kept))
        back = self.run_map(15)
        records, _ = replay(self.root, self.feed(), start)
        self.assertEqual({row["id"]: row["tombstone"] for row in records}, {moved: None, kept: None})
        self.assertEqual(records, sorted(records, key=lambda row: int(row["sequence"])))
        returned = next(row for row in records if row["id"] == moved)
        self.assertEqual(returned["association"]["source_keys"], ["farm-secret-0", "farm-secret-1"])
        self.assertTrue((self.root / returned["detail"]).is_file())
        self.assertEqual(self.feed()["epoch"], start["epoch"])

        # The neighbour leaves, for example after a correction. The feed withdraws the fire.
        start = self.feed()
        classify(self.db, neighbour, arrival, 20)
        gone = self.run_map(20)
        self.assertIsNone(resolve(self.root, gone, moved))
        self.assertEqual(replay(self.root, self.feed(), start)[0], [])
        add_revision(self.db, moved, 2, april, "late_data", footprint=self.outline(moved),
                     data=summary(tier="large", last_seen=april.isoformat()))
        add_revision(self.db, kept, 3, april, "coverage", data=summary(last_seen=april.isoformat()), footprint=self.outline(kept))
        gone = self.run_map(25)
        records, _ = replay(self.root, self.feed(), start)
        self.assertEqual({row["id"]: row["tombstone"] for row in records}, {moved: "withdrawn", kept: None})
        self.assertNotIn("farm-secret", json.dumps(records))

        # A later member in tree cover brings it back too.
        noon = april + timedelta(hours=4)
        member = self.heat.tree((LON + .004, LAT + .004), noon)
        self.heat.join(moved, (member, noon))
        grown = self.run_map(30)
        self.assertIsNotNone(resolve(self.root, grown, moved))
        self.assertLessEqual({*map(str, ids), str(member)}, self.points(grown))

        # Switch the rule off after the data are as they were. The files are the same as before.
        with self.db.transaction():
            self.db.execute("DELETE FROM fire_event_members WHERE detection_id = ANY(%s)", ([member, unseen],))
            self.db.execute("DELETE FROM detections WHERE id = ANY(%s)", ([member, neighbour, unseen],))
        self.assertIsNone(resolve(self.root, self.run_map(35), moved))
        undone = self.run_map(40, on=False)
        self.assertEqual(self.points(undone), everything)
        self.assertIsNotNone(resolve(self.root, undone, moved))
        again = self.contents(undone)
        self.assertEqual({name for name in off_files if off_files[name] != again.get(name)}, set())

    def outline(self, event_id):
        return self.db.execute("""SELECT footprint_key FROM fire_event_revisions
            WHERE event_id = %s ORDER BY revision LIMIT 1""", (event_id,)).fetchone()["footprint_key"]

    def all_land(self, pointer):
        rows = [line.split(",") for name, info in read_json(self.root / pointer["manifest"])["files"].items()
                if name.startswith("daily/") and name.endswith("aggregates.csv")
                for line in (self.root / info["path"]).read_text().splitlines()[1:]]
        counts = {}
        for resolution, cell, _, source, number in rows:
            counts[resolution, cell, source] = counts.get((resolution, cell, source), 0) + int(number)
        return counts

    def contents(self, pointer):
        """Name the data files that depend on the hotspots alone, not on the time of the map."""
        files = read_json(self.root / pointer["manifest"])["files"]
        return {name: info["sha256"] for name, info in files.items() if name.startswith(("daily/", "monthly/", "areas/recur"))}

    def test_off_is_the_same_as_a_map_without_the_rule(self):
        self.heat.fire(5211, (self.heat.field(), PASS))
        self.heat.tree(east(5000))
        with tempfile.TemporaryDirectory() as other:
            other = Path(other)
            for minute in (0, 5):
                self.run_map(minute, on=False)
                self.db.execute("DELETE FROM detection_crop_share")
                self.run_map(minute, on=False, root=other)

            def tree(root):
                return {str(path.relative_to(root)): sha256(path) for path in root.rglob("*")
                        # The list of old files has the time of the clock.
                        if path.is_file() and path.suffix != ".sqlite3" and path.name != "retired.json"}

            first, second = tree(self.root), tree(other)
            self.assertEqual({name for name in first.keys() | second.keys() if first.get(name) != second.get(name)}, set())
            self.assertNotIn("farmland", " ".join(first))

    def test_past_months_follow_the_rule(self):
        april = datetime(2024, 4, 1, 6, tzinfo=UTC)
        farm = [((LON, LAT), PASS), ((LON + .003, LAT + .00321), april)]
        ids = [self.heat.field(position, stamp) for position, stamp in farm]
        moved = self.heat.fire(5301, *zip(ids, (stamp for _, stamp in farm)), tier="large")
        self.heat.tree((LON + .2, LAT + .1), april)
        months = Months(self.root)

        def run(minute, on):
            """Show the months that are built, build the changed ones, and show them."""
            self.run_map(minute, on=on, map_months=months)
            with patch("publication_months.MAP_AGAIN", timedelta(days=-1)):
                built, left = months.refresh(600)
            self.assertEqual(left, 0)
            pointer = self.run_map(minute + 1, on=on, map_months=months)
            rows = {row["month"]: row for row in read_json(self.root / pointer["months"])["months"]}
            fires = {fire[0] for row in rows.values() for path in read_json(self.root / row["file"])["state_files"].values()
                     for fire in read_json(self.root / path)["fires"]}
            return {month: (row["hotspots"], row["other_land"], row["large_fires"]) for month, row in rows.items()}, fires, built

        # The first pass is at 01:30 on 1 April in India, so April holds all three hotspots.
        off, fires, _ = run(0, False)
        self.assertEqual((off["2024-04"], fires), ((3, 0, 1), {moved}))
        on, fires, built = run(5, True)
        self.assertEqual((on["2024-04"], fires), ((1, 2, 0), set()))
        self.assertIn("2024-04", built)
        self.assertNotIn("2024-02", built)
        again, fires, _ = run(10, False)
        self.assertEqual((again, fires), (off, {moved}))

    def test_the_rule_needs_a_land_reference(self):
        with patch.dict(os.environ, {"FIMRA_CONTEXT_REFERENCE_VERSION": ""}), \
                self.assertRaisesRegex(ValueError, "FIMRA_CONTEXT_REFERENCE_VERSION"):
            self.run_map(0)
        self.assertTrue(VERSION.startswith("farmland"))


if __name__ == "__main__":
    unittest.main()
