"""Synthetic tests of the public rule for large fires: 3 VIIRS hotspots close together in one pass."""

import json
import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import psycopg
import shapely
from psycopg.sql import SQL, Identifier

import large_fires_report
import publication_large_fires
from fire_cluster_geometry import components
from fire_clusters import VERSION as TRACKING
from pixel_footprints import pixel_footprint
from publication_area_cache import IST
from publication_events import LARGE_RULE, directory_listing, public_tier
from publication_feed_changes import historical_detail
from publication_files import read_json, sha256
from publication_large_fires import LargeFires
from publication_months import BIGGEST, FIRE_COLUMNS, Months
from steady_heat import CELL_METRES, GRID, SteadyPlaces
from test_publication_farmland import LAND, LAT, LON, Heat, east
from test_publication_months import Observed, Publication, india

DATABASE = os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test"
if DATABASE:
    # A test class that is imported by name would run a second time here.
    import test_publish_fire_map as base
    from publish_fire_map import publish
    from test_publication_events import resolve, summary
    from test_publication_feed import POINTER, add_revision
    from test_publish_fire_map import MASK, POLICY, database, database_role, threshold

FIRE = "IN-2025-" + "A" * 25
APRIL = datetime(2024, 4, 1, 6, tzinfo=UTC)
MARCH = datetime(2024, 3, 10, 6, tzinfo=UTC)
SEASON = datetime(2024, 3, 25, tzinfo=UTC)


def steady_at(lon):
    x, y = (int(value // CELL_METRES) for value in GRID.transform(lon, LAT))
    return SteadyPlaces([[x + dx, y + dy] for dx in range(-6, 7) for dy in range(-6, 7)])


class RuleTests(unittest.TestCase):
    def largest_cluster(self, *places):
        """Join the hotspots of one pass as the ledger does."""
        pixels = [{"key": number, "observed_at": APRIL + timedelta(seconds=seconds), "confidence": "n", "fixed_heat": False,
                   "footprint": shapely.to_wkb(pixel_footprint(*east(metres), "VIIRS", "VIIRS_NOAA20_NRT", 375, 375, 12)[0])}
                  for number, (metres, seconds) in enumerate(places)]
        return max(len(members) for members, _ in components(pixels, {"adjacency_gap_m": 100, "near_neighbor_seconds": 120}))

    def test_three_hotspots_have_to_lie_together(self):
        self.assertEqual(self.largest_cluster((0, 0), (375, 1)), 2)
        self.assertEqual(self.largest_cluster((0, 0), (375, 1), (750, 2)), 3)
        self.assertEqual(self.largest_cluster((0, 0), (375, 1), (3000, 2)), 2)
        self.assertEqual(self.largest_cluster((0, 0), (2000, 1), (4000, 2)), 1)

    def test_the_public_size(self):
        self.assertEqual([public_tier(tier, True) for tier in ("sighting", "tracked", "large")], ["large"] * 3)
        self.assertEqual([public_tier(tier, False) for tier in ("sighting", "tracked", "large")],
                         ["sighting", "tracked", "tracked"])
        self.assertEqual(public_tier("persistent_stationary_heat", True), "persistent_stationary_heat")

    def test_an_older_revision_takes_the_public_size(self):
        def size(count, large):
            core = {"tier": "large", "viirs_count": count}
            with patch("publication_feed_changes.event_core", return_value=core), \
                    patch("publication_feed_changes.outline", return_value=(None, False)):
                objects = Mock()
                return historical_detail(objects, {"event_id": FIRE}, None, None, large)[1]["tier"]

        self.assertEqual([size(9, None), size(9, {FIRE}), size(2, {FIRE}), size(9, set())],
                         ["large", "large", "tracked", "tracked"])

    def test_the_directory_has_pages_of_this_season_only(self):
        def entry(tier, last):
            row = {"id": last, "tier": tier, "first_seen": last, "last_seen": last}
            return [1, "key", [79, 21], "", [], [], None, row]

        current = {"old": entry("large", "2024-03-10T00:00:00Z"), "new": entry("large", "2024-04-01T00:00:00Z")}
        for large, expected in ((None, 2), ({"old", "new"}, 1)):
            self.assertEqual(len(json.loads(directory_listing(current, None, SEASON, large))["items"]), expected)


class StoreTests(unittest.TestCase):
    """The private list without a database."""

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (self.root / ".publisher").mkdir()
        self.store = LargeFires(self.root / ".publisher")

    def add(self, *fires, store=None):
        """Store fires as letter, first pass, last pass, hotspots, most in one pass, state and district."""
        with (store or self.store).open() as cache, cache:
            cache.executemany("INSERT OR REPLACE INTO fires VALUES (?, ?, ?, ?, ?, 3, ?, ?, 79.5, 21.5, 1)", [
                (FIRE + letter, first.isoformat(), last.isoformat(), hotspots, most, state, district)
                for letter, first, last, hotspots, most, state, district in fires])
            LargeFires.put(cache, ready=True)

    def test_the_biggest_first_in_the_month_of_the_last_pass_in_india(self):
        self.add(("A", india(2025, 3, 30), india(2025, 3, 31, 23, 59), 5, 3, 90, 901),
                 ("B", india(2025, 3, 30), india(2025, 4, 1), 40, 9, 90, None),
                 ("C", india(2025, 3, 2), india(2025, 3, 2), 7, 7, None, None),
                 ("D", india(2025, 3, 3), india(2025, 3, 3), 5, 5, 91, 911))
        months = self.store.months(IST)
        self.assertEqual({month: [row[0][-1] for row in rows] for month, rows in months.items()},
                         {"2025-03": ["C", "A", "D"], "2025-04": ["B"]})
        self.assertEqual(months["2025-03"][1], [FIRE + "A", "90", "901", india(2025, 3, 30).isoformat(),
                                                india(2025, 3, 31, 23, 59).isoformat(), 5, 79.5, 21.5, 3])
        moved = {FIRE + "C": 1}
        self.assertEqual(self.store.ids(moved), {FIRE + letter for letter in "ABD"})
        self.assertNotIn(FIRE + "C", self.store.facts(moved))
        self.assertEqual(self.store.facts()[FIRE + "D"], {
            "id": FIRE + "D", "last_seen": india(2025, 3, 3).isoformat(), "tree_cover_count": 3,
            "state_lgd_code": 91, "district_lgd_code": 911})

    def test_the_list_is_ready_after_the_last_day_and_the_last_change(self):
        self.assertFalse(self.store.ready())
        with self.store.open() as cache, cache:
            LargeFires.put(cache, first_day="2024-02-01", next_day="2024-02-02")
            self.assertEqual(self.store.days_left(cache), 2)
            self.store.finish(cache)
            self.assertFalse(self.store.get(cache, "ready"))
            LargeFires.put(cache, next_day="2024-01-31")
            cache.execute("INSERT INTO waiting VALUES ('fire')")
            self.store.finish(cache)
            self.assertFalse(self.store.get(cache, "ready"))
            cache.execute("DELETE FROM waiting")
            self.store.finish(cache)
        self.assertTrue(self.store.ready())

    def test_the_public_months_go_on_while_the_archive_is_read(self):
        from publish_fire_map import after_update

        store, months, clock = Mock(), Mock(), Mock()
        with patch.dict("os.environ", FIMRA_DATABASE_URL=""), patch("publish_fire_map.psycopg.connect"), \
                patch("publish_fire_map.time", clock):
            clock.monotonic.side_effect = [0, 60]
            after_update(months, store, 120)
            self.assertEqual(store.fill.call_args.args[1], 60)
            months.refresh.assert_called_once_with(60)
            # An error of the database stops the reading, and not the months.
            store.fill.side_effect = psycopg.OperationalError
            clock.monotonic.side_effect = [0, 5]
            after_update(months, store, 120)
            months.refresh.assert_called_with(115)

    def test_months_by_both_rules_stand_beside_each_other(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        days = [Observed(india(2025, 2, 5)), Observed(india(2025, 3, 5)), Observed(india(2025, 4, 5))]
        published = Publication(root, days, india(2025, 5, 2), [
            (FIRE + "A", india(2025, 3, 1), india(2025, 3, 5), 90, 901, "large")])
        published.build()
        old, files = published.index(), {path for path in root.rglob("*") if path.is_file()}
        self.assertNotIn("biggest", published.month("2025-03"))
        store, months = LargeFires(root / ".publisher"), published.months

        def build(by_rule):
            months.plan(published.inputs, published.days, months.places, "catalogue", published.cache, published.as_of, [],
                        large_fires=store, by_rule=by_rule)
            return months.refresh(600)

        def complete():
            return months.complete(published.inputs, published.days, published.as_of, store.months(IST))

        # Nothing is built before the list is ready, and the public months stay the same all the time.
        self.assertEqual(build(False), ([], 0))
        self.assertFalse(complete())
        self.add(*((letter, india(2025, 3, 1), india(2025, 3, 5 + number), 5 + number, 3, 90, 901)
                   for number, letter in enumerate("BCD")), store=store)
        self.assertEqual(build(False), (["2025-05", "2025-04", "2025-03", "2025-02"], 0))
        self.assertTrue(complete())
        self.assertEqual(published.index(), old)
        self.assertTrue(all(path.is_file() for path in files))
        self.assertEqual(months.prune(set()) & {old["2025-03"]["file"]}, {old["2025-03"]["file"]})

        self.assertEqual(build(True), ([], 0))
        march = published.month("2025-03")
        self.assertEqual(march["large_fires"], 3)
        with patch("publication_months.BIGGEST", 2), patch("publication_months.MAP_AGAIN", timedelta(days=-1)):
            self.add(("B", india(2025, 3, 1), india(2025, 3, 20), 50, 20, 90, 901), store=store)
            # A fire of an older month changed, so its month has to follow before the rule can go on.
            self.assertFalse(complete())
            self.assertEqual(build(True), (["2025-03"], 0))
            self.assertTrue(complete())
        march = published.month("2025-03")
        biggest = read_json(root / march["biggest"])
        self.assertEqual(biggest["fire_columns"], [*FIRE_COLUMNS, "most_in_one_pass"])
        self.assertEqual([row[0][-1] for row in biggest["fires"]], ["B", "D"])
        self.assertEqual([row[0][-1] for row in read_json(root / march["state_files"]["90"])["fires"]], ["B", "D", "C"])
        self.assertGreater(BIGGEST, 100)

        # Going back needs no work.
        self.assertEqual(build(False), ([], 0))
        self.assertEqual(published.index(), old)

    def test_the_report_counts_old_new_and_both(self):
        def page(letter, tier, last, state=90):
            return {"tier": tier, "first_seen": last.isoformat(), "last_seen": last.isoformat(),
                    "state_lgd_code": state, "state_name": "Demo State"}

        now = india(2025, 12, 10)
        pages = {"both": page("a", "large", india(2025, 12, 9)), "gone": page("b", "large", india(2025, 3, 5)),
                 "up": page("c", "sighting", india(2025, 11, 5)), "small": page("d", "tracked", india(2025, 12, 9))}
        new = {name: {"first_seen": last.isoformat(), "last_seen": last.isoformat(), "state": 90}
               for name, last in (("both", india(2025, 12, 9)), ("up", india(2025, 11, 5)), ("past", india(2025, 3, 31, 23)))}
        report = large_fires_report.compare(pages, new, now)
        self.assertEqual(report["period"], {"all": {"old": 2, "new": 3, "both": 1}, "last 7 days": {"old": 1, "new": 1, "both": 1},
                                            "2025-03": {"old": 1, "new": 1, "both": 0}})
        self.assertEqual(report["season"], {"2024-25 (from November)": {"old": 1, "new": 1, "both": 0},
                                            "2025-26 (from November)": {"old": 1, "new": 2, "both": 1}})
        self.assertEqual(report["state"], {"Demo State": {"old": 1, "new": 1, "both": 0}})
        self.assertEqual(report["pages"], {"now": 4, "added": 0, "written again once": {"this season": 1, "older": 1},
                                           "large fires without a page": 1})


class Fires(Heat):
    """Add synthetic fires with their hotspots in each satellite pass."""

    def __init__(self, db):
        super().__init__(db)
        self.clusters = []

    def passes(self, event_id, position, hotspots):
        """Store one cluster for each pass, as hours after the first one and a number of hotspots."""
        for stamp, number in hotspots:
            key = uuid4().hex * 2
            self.clusters.append(key)
            outline = shapely.box(position[0], position[1], position[0] + .01, position[1] + .01)
            self.db.execute("""
                INSERT INTO fire_pass_clusters (parameter_version, cluster_key, pass_key, pass_method, satellite, input_window,
                    footprint, centroid, viirs_count, footprint_methods, frp_by_sensor, tree_cover, fixed_heat, sealed,
                    link_observed_at, link_footprint)
                VALUES (%s, %s, %s, 'time', 'NOAA-20', tstzrange(%s, %s, '[]'), ST_Multi(ST_GeomFromWKB(%s, 4326)),
                    ST_SetSRID(ST_MakePoint(%s, %s), 4326), %s, ARRAY['fixture'], '{}', '{}', false, true, %s, %s)
            """, (TRACKING, key, key, stamp, stamp, outline.wkb, *position, number, stamp, outline.wkb))
            self.db.execute("""
                INSERT INTO fire_provisional_cluster_links
                VALUES (%s, %s, %s, %s, %s, %s, NULL, 'new', ARRAY[]::text[], %s, %s, false, 0, 0, 12, 12)
            """, (TRACKING, stamp.date(), key, key, stamp, key, number, number))
            self.db.execute("INSERT INTO fire_event_clusters VALUES (%s, %s, %s)", (TRACKING, key, event_id))

    def seen(self, number, place, stamp, *hotspots, tier="tracked", make="tree", coarse=0):
        """Add a fire with these numbers of VIIRS hotspots in passes that are six hours apart."""
        position = LON + place, LAT
        stamps = [stamp + timedelta(hours=6 * index) for index in range(len(hotspots))]
        members = [(getattr(self, make)((position[0] + .001 * index, LAT), when), when)
                   for when, total in zip(stamps, hotspots, strict=True) for index in range(total)]
        members += [(self.spot((position[0], LAT + .001 * index), stamp, product="MODIS_NRT"), stamp) for index in range(coarse)]
        event_id = self.fire(number, *members, tier=tier, viirs_count=sum(hotspots), tree_cover_count=sum(hotspots),
                             state_lgd_code=9001, district_lgd_code=9101)
        self.passes(event_id, position, zip(stamps, hotspots))
        return event_id


@unittest.skipUnless(DATABASE, "requires the dedicated publisher database")
class LargeFireLedgerTests(unittest.TestCase):
    """Check the edges of the rule in a transaction that is never committed."""

    def setUp(self):
        self.db = self.enterContext(database())
        self.enterContext(self.db.transaction(force_rollback=True))
        self.db.execute("SET LOCAL TIME ZONE 'UTC'")
        threshold(self.db, f"large-{uuid4().hex}")
        for month in ("2024-03-01", "2024-04-01"):
            self.db.execute("SELECT ensure_detection_partition(%s)", (month,))
        self.fires = Fires(self.db)
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = LargeFires(folder)
        # The snapshot of each day cannot start inside the transaction of this test.
        self.enterContext(patch.object(publication_large_fires, "begin"))

    def large(self, steady=None, sites=(), moved=()):
        self.store.view = MASK, POLICY, sites, steady
        self.assertTrue(self.store.fill(self.db, 600, rest=0)["ready"])
        return self.store.ids(moved) & set(self.fires.fires)

    def test_edges(self):
        three = self.fires.seen(6101, 0, APRIL, 3, tier="sighting")
        later = self.fires.seen(6102, .1, APRIL, 1, 2, 3, 1)
        self.fires.seen(6103, .2, APRIL, 2)
        # Three passes with one hotspot, and the older rule of 3 passes and 8 hotspots.
        self.fires.seen(6104, .3, APRIL, 1, 1, 1)
        self.fires.seen(6105, .4, APRIL, 2, 2, 2, 2, tier="large")
        # MODIS adds nothing.
        self.fires.seen(6106, .5, APRIL, 2, coarse=4)
        # Less than half of the hotspots are in tree cover, or the fire is outside the country.
        event = self.fires.fire(6107, *[(self.fires.tree((LON + .6, LAT), APRIL), APRIL)], viirs_count=9, tree_cover_count=4)
        self.fires.passes(event, (LON + .6, LAT), [(APRIL, 9)])
        self.fires.seen(6108, 71 - LON, APRIL, 5)
        self.assertEqual(self.large(), {three, later})
        rows = {row[0]: row for rows in self.store.months(IST).values() for row in rows}
        self.assertEqual((rows[later][5], rows[later][8], rows[later][1]), (7, 3, "9001"))

    def test_steady_heat_goes_first(self):
        kept, hot = self.fires.seen(6111, 0, APRIL, 3), self.fires.seen(6112, .3, APRIL, 5)
        self.fires.seen(6113, .5, APRIL, 5, tier="persistent_stationary_heat")
        self.assertEqual(self.large(), {kept, hot})
        self.store.path.unlink()
        self.assertEqual(self.large(steady_at(LON + .3)), {kept})

    def test_a_merged_fire_is_not_counted_twice(self):
        kept, merged = self.fires.seen(6121, 0, APRIL, 4), self.fires.seen(6122, .1, APRIL, 4)
        add_revision(self.db, merged, 2, APRIL, "merge", footprint=None, redirect=kept,
                     data={"lineage_state": "merged", "merged_into": kept})
        self.assertEqual(self.large(), {kept})


@unittest.skipUnless(DATABASE, "requires the dedicated publisher database")
class LargeFirePublicationTests(unittest.TestCase):
    """Publish with the rule off, in preparation, on and off again."""

    def setUp(self):
        self.db = self.enterContext(database())
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.before = self.db.execute("SELECT version FROM fire_map_threshold_setting").fetchone()
        self.fires = Fires(self.db)
        self.addCleanup(self.clean)
        threshold(self.db, f"large-{uuid4().hex}")
        for month in ("2024-03-01", "2024-04-01"):
            self.db.execute("SELECT ensure_detection_partition(%s)", (month,))
        self.enterContext(patch.dict(os.environ, {"FIMRA_CONTEXT_REFERENCE_VERSION": LAND}))
        # The fires of early March are from a season before this one.
        self.enterContext(patch("publication_events.event_season_start", return_value=SEASON))

    def clean(self):
        with database() as db, db.transaction():
            events = self.fires.fires
            keys = [row["footprint_key"] for row in db.execute(
                "SELECT footprint_key FROM fire_event_revisions WHERE event_id = ANY(%s) AND footprint_key IS NOT NULL", (events,))]
            for table in ("fire_event_clusters", "fire_event_members", "fire_event_revisions", "fire_events",
                          "fire_event_publication_changes"):
                db.execute(f"DELETE FROM {table} WHERE event_id = ANY(%s)", (events,))
            for table in ("fire_provisional_cluster_links", "fire_pass_clusters"):
                db.execute(f"DELETE FROM {table} WHERE cluster_key = ANY(%s)", (self.fires.clusters,))
            db.execute("DELETE FROM fire_event_footprints WHERE footprint_key = ANY(%s)", (keys,))
            db.execute("DELETE FROM detections WHERE source_key LIKE 'farm-%'")
            if self.before:
                db.execute("UPDATE fire_map_threshold_setting SET version = %s", (self.before["version"],))
            else:
                db.execute("DELETE FROM fire_map_threshold_setting")

    def update(self, minute, rule="0", *, root=None, work=True, **options):
        """Publish, and do the work after the update, as the publisher does."""
        root = root or self.root
        months = Months(root)
        store = None if rule == "0" else LargeFires(root / ".publisher", switch=rule == "1")
        cutoff = datetime(2024, 4, 1, 12, minute, tzinfo=UTC)
        with database() as worker:
            publish(worker, root, cutoff, MASK, POLICY, day_count=20, month_count=2,
                    publish_events=True, event_scope="season-large", ogc_url="https://example.org/published/ogc",
                    publish_briefs=True, map_months=months, large_fires=store, **options)
            if work:
                if store:
                    self.assertTrue(store.fill(worker, 600, rest=0)["ready"])
                # The record of a month holds the time when it was built, and the next version is named after it.
                clock = Mock(wraps=datetime, now=Mock(return_value=cutoff))
                with patch("publication_months.MAP_AGAIN", timedelta(days=-1)), patch("publication_months.datetime", clock):
                    self.assertEqual(months.refresh(600)[1], 0)
        return read_json(root / "latest.json")

    def shown(self, pointer):
        """Read the large fires in each public place that names them."""
        mine = set(self.fires.fires)
        directory = {row["id"] for row in read_json(self.root / pointer["events"]["directory"])["items"] if row["tier"] == "large"}
        recent = {row["id"] for row in read_json(self.root / pointer["events"]["listing"])["items"] if row["tier"] == "large"}
        months = {row[0] for month in read_json(self.root / pointer["months"])["months"]
                  for path in read_json(self.root / month["file"])["state_files"].values()
                  for row in read_json(self.root / path)["fires"]}
        pages = {event for event in mine if (path := resolve(self.root, pointer, event)) and read_json(path)["tier"] == "large"}
        briefs = {row["id"] for path in read_json(self.root / pointer["briefs"])["periods"].values()
                  for row in read_json(self.root / path)["india"]["largest_events"]}
        return [found & mine for found in (directory, recent, months, pages, briefs)]

    def test_the_rule_goes_on_and_off_in_one_update(self):
        three = self.fires.seen(6201, 0, APRIL, 3, tier="sighting")
        both = self.fires.seen(6202, .1, APRIL - timedelta(days=1), 4, 3, 3, tier="large")
        spread = self.fires.seen(6203, .2, APRIL - timedelta(days=1), 2, 2, 2, 2, tier="large")
        past = self.fires.seen(6204, .3, MARCH, 3)
        past_spread = self.fires.seen(6205, .4, MARCH, 2, 2, 2, 2, tier="large")
        old = [{both, spread, past_spread}, {both, spread}, *[{both, spread, past_spread}] * 3]
        new = [{three, both}, {three, both}, {three, both, past}, {three, both}, {three, both, past}]

        self.update(0)
        off = self.update(1)
        self.assertEqual(self.shown(off), old)
        self.assertNotIn("large_rule", off)
        epoch = read_json(self.root / POINTER)["epoch"]

        # The first update with the setting changes nothing. It has no list and no months yet.
        waiting = self.update(5, "1")
        self.assertEqual(self.shown(waiting), old)
        self.assertNotIn("large_rule", waiting)
        on = self.update(10, "1")
        self.assertEqual(self.shown(on), new)
        self.assertEqual(on["large_rule"], LARGE_RULE)
        self.assertNotEqual(read_json(self.root / POINTER)["epoch"], epoch)
        # A fire that loses the label keeps its page. A fire of a past season gets none.
        self.assertEqual(read_json(resolve(self.root, on, past_spread))["tier"], "tracked")
        self.assertIsNone(resolve(self.root, on, past))
        march = read_json(self.root / next(row for row in read_json(self.root / on["months"])["months"]
                                           if row["month"] == "2024-03")["file"])
        # The last pass over the first one was at 23:30 on 31 March in India.
        self.assertEqual([row[0] for row in read_json(self.root / march["biggest"])["fires"] if row[0] in self.fires.fires],
                         [both, past])

        # The same data give the same pages.
        again = self.update(11, "1")
        self.assertEqual((again["events"]["directory"], again["events"]["id_index"]), (on["events"]["directory"], on["events"]["id_index"]))

        # A later pass makes one more fire large, in one update.
        self.fires.passes(spread, (LON + .2, LAT), [(APRIL + timedelta(hours=1), 5)])
        add_revision(self.db, spread, 2, APRIL, "coverage", footprint=self.outline(spread), data=summary(
            tier="large", first_seen=(APRIL - timedelta(days=1)).isoformat(), last_seen=(APRIL + timedelta(hours=1)).isoformat(),
            viirs_count=13, tree_cover_count=13))
        self.update(15, "1")
        grown = self.update(16, "1")
        self.assertEqual(self.shown(grown), [ids | {spread} for ids in new])

        self.update(20, "0")
        back = self.update(21, "0")
        self.assertEqual(self.shown(back), old)
        self.assertNotIn("large_rule", back)

    def outline(self, event_id):
        return self.db.execute("""SELECT footprint_key FROM fire_event_revisions
            WHERE event_id = %s ORDER BY revision LIMIT 1""", (event_id,)).fetchone()["footprint_key"]

    def test_preparation_changes_no_public_file(self):
        self.fires.seen(6211, 0, APRIL, 3, tier="sighting")
        self.fires.seen(6212, .2, APRIL - timedelta(days=1), 2, 2, 2, 2, tier="large")
        with tempfile.TemporaryDirectory() as other:
            other = Path(other)
            for minute in (0, 5):
                self.update(minute)
                self.update(minute, "prepare", root=other)

            def tree(root):
                return {str(path.relative_to(root)): sha256(path) for path in root.rglob("*")
                        if path.is_file() and ".publisher" not in path.parts and path.name != "retired.json"}

            first, second = tree(self.root), tree(other)
            self.assertEqual({name for name in first if first[name] != second.get(name)}, set())
            # Only the months that wait for the switch are extra.
            self.assertTrue(second.keys() - first.keys())
            self.assertTrue(all(name.startswith("o/") for name in second.keys() - first.keys()))

    def test_farmland_and_steady_heat_go_first(self):
        field = self.fires.seen(6221, 0, APRIL, 4, tier="large", make="field")
        hot = self.fires.seen(6222, .3, APRIL, 4)
        kept = self.fires.seen(6223, .6, APRIL, 4)
        with patch("publish_fire_map.steady_places", return_value=steady_at(LON + .3)):
            for minute, farmland, expected in ((0, False, {field, kept}), (10, True, {kept})):
                with self.subTest(farmland=farmland):
                    self.update(minute, "1", steady_heat=True, farmland_rule=farmland)
                    self.update(minute + 1, "1", steady_heat=True, farmland_rule=farmland)
                    pointer = self.update(minute + 2, "1", steady_heat=True, farmland_rule=farmland)
                    self.assertEqual(self.shown(pointer), [expected] * 5)
                    self.assertEqual(read_json(resolve(self.root, pointer, hot))["tier"], "persistent_stationary_heat")
                    self.assertEqual(resolve(self.root, pointer, field) is None, farmland)

    def test_the_publisher_role_can_read_the_clusters(self):
        fire = self.fires.seen(6231, 0, APRIL, 3)
        role = f"test_large_{uuid4().hex}"
        self.db.execute(SQL("CREATE ROLE {}").format(Identifier(role)))
        self.addCleanup(base.PublicationIntegration.drop_admin_test_role, role)
        self.db.execute(Path("/event-publisher-grants.sql").read_text().replace("fimra_public_publisher", role))
        (self.root / ".publisher").mkdir()
        store = LargeFires(self.root / ".publisher")
        store.view = MASK, POLICY, (), None
        with database_role(self.db, role):
            self.assertTrue(store.fill(self.db, 600, rest=0)["ready"])
        self.assertIn(fire, store.ids())

    def test_the_rule_needs_months(self):
        with database() as worker, self.assertRaisesRegex(ValueError, "FIMRA_PUBLISH_MONTHS=1"):
            publish(worker, self.root, datetime(2024, 4, 1, 12, tzinfo=UTC), MASK, POLICY, day_count=2, month_count=1,
                    publish_events=True, large_fires=LargeFires(self.root / ".publisher"))


if __name__ == "__main__":
    unittest.main()
