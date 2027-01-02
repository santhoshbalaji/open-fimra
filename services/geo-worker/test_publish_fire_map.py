"""Synthetic publication policy, reader validation, and scale benchmark."""

import csv
import gzip
import json
import os
import shutil
import struct
import tempfile
import time
import unittest
from collections import Counter
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import psycopg
import pyarrow.parquet as pq
from h3 import cell_to_parent, latlng_to_cell
from osgeo import gdal
from psycopg.rows import dict_row
from psycopg.sql import Identifier, SQL

import publish_fire_map as publisher
from admin_assignment import admin_available, assign_admin_day
from publication_events import event_season_start, in_page_scope
from publication_objects import GRACE_SECONDS, SWEEP_SECONDS, snapshot_file
from publication_formats import POINTS, age_bucket, daily, map_layers, monthly
from publication_recurrence import DISTRICT, INDEX, TILES, archive_days, season_coverage
from publication_rights import CC_BY, NOTICE, RIGHTS_URL, download_readme, rights
from publication_rows import freshness, product_satellites, satellite_name, utc_text
from publication_steps import StepTimes
from publication_rows import settings
from publish_fire_map import configured_sources, publish, read_json, sha256, write_agency_observations, write_json
from shapely import box, from_wkb, prepare

NOW = datetime(2026, 1, 16, 12, tzinfo=UTC)
MASK = box(72, 12, 88, 28)
prepare(MASK)
POLICY = "synthetic"
PRIVATE_TOKEN = "synthetic-private-boundary-sentinel"
PRIVATE_VERTEX = (77.123456789, 25.987654321)


def database():
    return psycopg.connect(autocommit=True, row_factory=dict_row)


def threshold(db, name="tc50-india-v1", value=50):
    db.execute("INSERT INTO fire_map_thresholds VALUES (%s, 'india-v1', 'test-method', %s)", (name, value))
    db.execute("""
        INSERT INTO fire_map_threshold_setting VALUES (true, %s)
        ON CONFLICT (singleton) DO UPDATE SET version = excluded.version
    """, (name,))


def poll(db, started, observed, success):
    db.execute("""
        INSERT INTO ingest_runs (kind, source, product, window_start, window_end, started_at, finished_at,
                                 status, error_message, installation_poll, fetched_at,
                                 latest_observed_at, latest_by_satellite)
        VALUES ('poll', 'firms', 'VIIRS_NOAA20_NRT', %s, %s, %s, %s, %s, %s, true, %s, %s, %s)
    """, (started - timedelta(days=1), started, started, started, "succeeded" if success else "failed",
          None if success else "synthetic failure", started if success else None, observed,
          json.dumps({"N20": observed.isoformat()}) if observed else None))


def insert(db, key, stamp, lon, lat, share=None, *, source="firms", product="VIIRS_NOAA20_NRT"):
    point_id = db.execute("""
        INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom)
        VALUES (%s, %s, %s, 'N20', 'VIIRS', %s, ST_SetSRID(ST_Point(%s, %s), 4326))
        RETURNING id
    """, (source, product, key, stamp, lon, lat)).fetchone()["id"]
    if share is not None:
        classify(db, point_id, stamp, share)
    return point_id


def classify(db, point_id, stamp, share):
    db.execute("""
        UPDATE detection_enrichment
        SET reference_version = t.reference_version, share_method_version = t.share_method_version,
            threshold_version = t.version, tree_cover_share = %s, in_tree_cover = %s >= t.tree_cover_threshold
        FROM fire_map_threshold_setting s JOIN fire_map_thresholds t USING (version)
        WHERE (detection_id, observed_at) = (%s, %s)
    """, (share, share, point_id, stamp))


def link(db, alias, stamp, primary, anchor):
    db.execute("""
        INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
        VALUES (%s, %s, %s, %s, 'same_observation', 0)
    """, (alias, stamp, primary, anchor))


def asset(version, name):
    return snapshot_file(version, read_json(version / "manifest.json")["files"], name)


def changes(version):
    with gzip.open(asset(version, "changes.ndjson.gz"), "rt", encoding="utf-8") as file:
        return [json.loads(line) for line in file]


def legacy_activity(path):
    activity = path / "activity.parquet"
    without_fine = pq.read_table(activity).drop(["cell_r8"])
    pq.write_table(without_fine, activity)


def synthetic_admin_version(db, version, district_name):
    db.execute("INSERT INTO ref_admin.builds (source_version, manifest) VALUES (%s, %s::jsonb)",
               (version, json.dumps({"private_note": PRIVATE_TOKEN})))
    db.execute("""
        INSERT INTO ref_admin.units (source_version, level, lgd_code, name, state_lgd_code, geom)
        VALUES (%s, 'state', 9001, 'Demo State', NULL, ST_Multi(ST_MakeEnvelope(73, 13, 85, 27, 4326))),
               (%s, 'district', 9101, %s, 9001, ST_Multi(ST_MakeEnvelope(74, 14, 80, 27, 4326))),
               (%s, 'district', 9102, 'Empty Demo District', 9001,
                ST_Multi(ST_MakeEnvelope(%s, %s, 78, 26, 4326)))
    """, (version, version, district_name, version, *PRIVATE_VERTEX))
    db.execute("""
        INSERT INTO ref_admin.unit_parts SELECT source_version, level, lgd_code, geom
        FROM ref_admin.units WHERE source_version = %s
    """, (version,))


@contextmanager
def database_role(db, role):
    db.execute(SQL("SET ROLE {}").format(Identifier(role)))
    try:
        yield
    finally:
        db.execute("RESET ROLE")


class PublicationUnitTests(unittest.TestCase):
    def test_hotspot_links_require_a_public_point_and_published_event_membership(self):
        from publication_map_links import hotspot_events

        observed = NOW - timedelta(hours=1)
        event = "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAE"
        names = {event: [42, "published-key"]}
        db = Mock()
        db.execute.return_value = [
            {"root_id": 1, "root_at": observed, "event_id": event, "sequence": 42, "source_key": "published"},
            {"root_id": 2, "root_at": observed, "event_id": event, "sequence": 42, "source_key": "clipped"},
            {"root_id": 3, "root_at": observed, "event_id": event, "sequence": 43, "source_key": "published"},
            {"root_id": 4, "root_at": observed, "event_id": event, "sequence": 42, "source_key": "published"},
        ]
        points = [{"hotspot_id": str(i), "observed_at": observed} for i in (1, 2, 3)]
        with patch("publication_map_links.parquet_rows", return_value=points), \
                patch("publication_map_links.catalogue_refs", return_value={"current": names}), \
                patch("publication_map_links.read_json", return_value={"source_keys": ["published"]}):
            self.assertEqual(hotspot_events(db, Path("/synthetic"), "catalogue", [Path("day")], NOW),
                             {"1": event})

    def test_recurrence_coverage_grows_with_older_archive_windows(self):
        def receipt(stem, first, last):
            return {"stem": stem, "start": datetime.fromisoformat(first), "stop": datetime.fromisoformat(last)}

        # These UTC receipts touch at IST midnight, even when the satellite changes.
        newer = [receipt("NOAA20", "2021-01-31T18:30Z", "2022-10-31T18:30Z"),
                 receipt("NOAA21", "2022-10-31T18:30Z", "2023-11-13T18:30Z")]
        db = Mock()
        db.execute.return_value = newer
        cutoff = datetime.fromisoformat("2023-11-15T00:00Z")
        days = archive_days(db, cutoff)
        seasons = season_coverage(days, cutoff)
        self.assertEqual(seasons, [
            {"id": 2020, "label": "2020-21", "first_day": "2021-02-01", "last_day": "2021-06-30",
             "complete": False, "status": "partial"},
            {"id": 2021, "label": "2021-22", "first_day": "2021-11-01", "last_day": "2022-06-30",
             "complete": True, "status": "complete"},
            {"id": 2022, "label": "2022-23", "first_day": "2022-11-01", "last_day": "2023-06-30",
             "complete": True, "status": "complete"},
            {"id": 2023, "label": "2023-24", "first_day": "2023-11-01", "last_day": "2023-11-13",
             "complete": False, "status": "in progress"},
        ])
        self.assertEqual(season_coverage(days, datetime.fromisoformat("2024-06-30T18:30Z"))[-1]["status"], "partial")

        db.execute.return_value = [receipt("SNPP", "2019-10-31T18:30Z", "2021-01-31T18:30Z"), *newer]
        extended = season_coverage(archive_days(db, cutoff), cutoff)
        self.assertEqual([season["id"] for season in extended], [2019, 2020, 2021, 2022, 2023])
        self.assertEqual(sum(season["complete"] for season in extended), 4)

        # One missing archive day makes a season partial even with both endpoints covered.
        db.execute.return_value = [receipt("SNPP", "2023-10-31T18:30Z", "2024-02-28T18:30Z"),
                                   receipt("SNPP", "2024-02-29T18:30Z", "2024-06-30T18:30Z")]
        cutoff = datetime.fromisoformat("2024-07-01T00:00Z")
        self.assertEqual(season_coverage(archive_days(db, cutoff), cutoff), [
            {"id": 2023, "label": "2023-24", "first_day": "2023-11-01", "last_day": "2024-06-30",
             "complete": False, "status": "partial"},
        ])

    def test_event_page_scope_uses_the_publish_cutoff_in_ist(self):
        november = datetime(2026, 10, 31, 18, 30, tzinfo=UTC)
        last_november = november.replace(year=2025)
        for cutoff in (NOW, NOW.replace(month=7), november - timedelta(microseconds=1)):
            self.assertEqual(event_season_start(cutoff, "season-large"), last_november)
        self.assertEqual(event_season_start(november, "season-large"), november)
        old = {"tier": "tracked", "last_seen": (november - timedelta(hours=1)).isoformat()}
        self.assertTrue(in_page_scope(old, last_november))
        self.assertFalse(in_page_scope(old, november))
        self.assertTrue(in_page_scope({**old, "tier": "large"}, november))
        self.assertTrue(in_page_scope({**old, "last_seen": november.isoformat()}, november))
        self.assertTrue(in_page_scope(old, event_season_start(november, publisher.DEFAULT_EVENT_SCOPE)))
        with self.assertRaisesRegex(ValueError, "FIMRA_PUBLISH_EVENT_SCOPE"):
            event_season_start(november, "invalid")

    def test_rights_state_emergency_limits_and_observation_years(self):
        for years, expected in [
            (set(), "No Copernicus Sentinel-3 observations in this snapshot."),
            ({2026}, "Contains modified Copernicus Sentinel data 2026."),
            ({2027, 2025, 2026}, "Contains modified Copernicus Sentinel data 2025–2027."),
        ]:
            publication = rights(years)
            self.assertTrue(publication["notice"].startswith(
                "In an emergency in India, call 112. To report a fire, contact the local forest department."))
            sentinel = next(item for item in publication["upstream"] if item["id"] == "cdse")
            self.assertEqual(sentinel["credit"], expected)

    def test_download_readme_credits_only_actual_sentinel_years(self):
        readme = download_readme({2026, 2024})
        for text in (NOTICE, CC_BY, RIGHTS_URL, "Credit Open FIMRA Fire Map", "snapshot date or version",
                     "indicate any changes", "Contains modified Copernicus Sentinel data 2024, 2026.",
                     "NASA", "Source: NOAA/NESDIS.", "ESA WorldCover"):
            self.assertIn(text, readme)
        self.assertNotIn("EUMETSAT LSA SAF", readme)
        self.assertNotIn("2025", readme)
        self.assertNotIn("modified Copernicus Sentinel data 20", download_readme(set()))

    def test_configured_source_flags(self):
        with patch.dict(os.environ, {"FIMRA_FIRMS_ENABLED": "true", "FIMRA_NOAA_NODD_ENABLED": "1",
                                     "FIMRA_CDSE_ENABLED": "false", "FIMRA_LSASAF_ENABLED": ""}, clear=True):
            self.assertEqual(configured_sources(), {"firms": True, "noaa_nodd": True, "cdse": False, "lsasaf": False})
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(configured_sources(), {})

    def test_step_times_stay_private_and_bounded(self):
        with tempfile.TemporaryDirectory() as tmp, patch("builtins.print") as output:
            work = Path(tmp)
            for cycle in range(3):
                steps = StepTimes()
                steps("days")
                steps("fire pages")
                steps("days")
                with patch("publication_steps.MAX_BYTES", 100):
                    steps.save(work, NOW + timedelta(minutes=5 * cycle), "fixture")
            self.assertIn("Fire Map steps", output.call_args.args[0])
            self.assertEqual({path.name for path in work.iterdir()}, {"step-times.ndjson", "step-times.old.ndjson"})
            row = json.loads((work / "step-times.ndjson").read_text())
            self.assertEqual((row["cutoff"], row["result"], list(row["steps"])),
                             ("2026-01-16T12:10:00Z", "fixture", ["days", "fire pages", "other"]))

    def test_bucket_edges(self):
        self.assertEqual([age_bucket(timedelta(hours=n)) for n in (0, 5, 6, 23, 24, 71, 72, 167)],
                         ["lt_6h", "lt_6h", "6h_24h", "6h_24h", "1d_3d", "1d_3d", "3d_7d", "3d_7d"])


    def test_satellite_aliases(self):
        self.assertEqual(satellite_name("n20"), product_satellites("VIIRS_NOAA20_EFIRE")[0])
        self.assertEqual(satellite_name("S3A"), product_satellites("SLSTR_S3A_FRP")[0])

    def test_empty_map(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            budget = map_layers(path, [], NOW)
            self.assertTrue(budget["points_24h_initial"])
            self.assertEqual(read_json(path / "hotspots-24h.geojson")["features"], [])
            with gdal.OpenEx(str(path / "hotspots-7d.fgb"), gdal.OF_VECTOR) as flat:
                self.assertEqual(flat.GetLayer().GetFeatureCount(), 0)

    def test_fine_map_cells_preserve_coarse_map_and_download_counts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            day = root / "day"
            day.mkdir()
            monthly_path = root / "month"
            monthly_path.mkdir()
            rows = [(NOW - timedelta(hours=hours), lat, lon, land, source, None)
                    for hours, lat, lon, land, source in (
                        (1, 22.0057, 78.057, "outside_tree_cover", "firms"),
                        (20, 22.0057, 78.057, "outside_tree_cover", "noaa_nodd"),
                        (25, 23, 77, "unclassified", "firms"),
                        (80, 22, 78, "in_tree_cover", "cdse"),
                        (168, 22, 78, "in_tree_cover", "noaa_nodd"),
                    )]
            daily(day, iter(rows))
            monthly(monthly_path, [day])
            map_layers(root, [day], NOW)

            def cells_at(resolution):
                return read_json(root / f"h3-r{resolution}.json")["rows"]

            def totals(resolution):
                counts = Counter()
                for _, land, source, age, count in cells_at(resolution):
                    counts[land, source, age] += count
                return counts

            self.assertEqual(sum(totals(6).values()), 4)
            self.assertEqual(totals(7), totals(6))
            self.assertEqual(totals(8), totals(6))
            direct = latlng_to_cell(22.0057, 78.057, 6)
            fine = latlng_to_cell(22.0057, 78.057, 8)
            self.assertNotEqual(cell_to_parent(fine, 6), direct)
            for level, cell in ((6, direct), (7, cell_to_parent(fine, 7)), (8, fine)):
                self.assertIn([cell, "outside_tree_cover", "firms", "lt_6h", 1], cells_at(level))
            for path in (day, monthly_path):
                counts = pq.read_table(path / "aggregates.parquet").to_pylist()
                self.assertEqual({row["resolution"] for row in counts}, {3, 4, 5, 6})
                self.assertEqual(sum(row["count"] for row in counts), 20)

    def test_legacy_day_rebuilds_once_and_only_for_the_map_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            days = {}
            for observed in (NOW - timedelta(days=8), NOW - timedelta(days=7) + timedelta(hours=1)):
                stamp = observed.date().isoformat()
                path = root / stamp / "same-key"
                path.mkdir(parents=True)
                daily(path, iter([(observed, 22, 78, "outside_tree_cover", "firms", None)]))
                legacy_activity(path)
                days[stamp] = path
            old, recent = days.values()
            original = (recent / "activity.parquet").read_bytes()

            def build(stage, start):
                daily(stage, iter([(start + timedelta(hours=13), 22, 78, "outside_tree_cover", "firms", None)]))
                (stage / "README.txt").touch()

            build = Mock(side_effect=build)
            selected, fine = publisher.map_day_builds(days, NOW, build)
            self.assertEqual(selected, fine)
            self.assertEqual(selected, [recent.with_name("same-key-r8")])
            build.assert_called_once()
            self.assertEqual(build.call_args.kwargs["start"].date().isoformat(), recent.parent.name)
            self.assertEqual((recent / "activity.parquet").read_bytes(), original)
            self.assertEqual(list(old.parent.iterdir()), [old])

            build.reset_mock()
            self.assertEqual(publisher.map_day_builds(days, NOW, build), (selected, fine))
            self.assertEqual(publisher.map_day_builds(days, NOW + timedelta(days=1), build), ([], []))
            build.assert_not_called()

    def test_fire_groups_join_footprints_and_keep_coarse_pixels_as_points(self):
        from publication_fire_groups import fire_groups
        from steady_heat import SteadyPlaces
        from test_steady_heat import cells_near

        def point(identity, lon, hours, **fields):
            return {"hotspot_id": str(identity), "observed_at": NOW - timedelta(hours=hours), "longitude": lon,
                    "latitude": 22.0, "product": "VIIRS_NOAA20_NRT", "satellite": "N20", "instrument": "VIIRS",
                    "scan_m": 400, "track_m": 400, "frp_mw": 5, "tree_cover_share": 80, "state": "Demo State",
                    "state_lgd_code": "999", "district": "Demo District", "district_lgd_code": "9991", **fields}

        coarse = {"product": "SLSTR_S3A_FRP", "satellite": "S3A", "instrument": "SLSTR", "scan_m": 1000, "track_m": 1000}
        points = [
            # Two footprints touch. The older one is outside the last day.
            point(1, 78.0, 50), point(2, 78.0039, 5, frp_mw=9.44),
            # A coarse pixel nearby joins them. The next one stands alone.
            point(3, 78.006, 6, **coarse), point(4, 79.0, 30, **coarse),
            # Twelve passes over one place read as steady heat.
            *(point(10 + n, 80.0, 12 * n + 1) for n in range(12)),
            # A tracked steady site keeps that label with a single hotspot.
            point(40, 81.0, 40), point(41, 78.0, 24 * 8),
        ]
        db = Mock()
        db.execute.return_value = []
        event = "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAE"
        with patch("publication_fire_groups.parquet_rows", return_value=points):
            result = fire_groups(db, [Path("day")], NOW, {NOW.date(): [40]}, {"2": event}, large={event})
        groups = {group["id"]: group for group in result["groups"]}
        self.assertEqual(set(groups), {"1", "4", "10", "40"})
        joined = groups["1"]
        self.assertEqual((joined["members"], joined["hotspots"], joined["passes"], joined["event"]),
                         (["1", "2", "3"], 3, 3, event))
        self.assertEqual((joined["frp_mw_max"], joined["day"]["hotspots"]), (9.4, 2))
        self.assertEqual((joined["satellites"], joined["large"]), (["NOAA-20", "Sentinel-3A"], True))
        self.assertNotIn("large", groups["4"])
        self.assertAlmostEqual(joined["area_km2"], .32, 1)
        # One outline for the week, and a smaller one for the last day.
        self.assertEqual(len(joined["outline"]), 1)
        self.assertGreater(min(x for x, _ in joined["day"]["outline"][0][0]), min(x for x, _ in joined["outline"][0][0]))
        self.assertNotIn("steady", joined)
        self.assertNotIn("outline", groups["4"])
        self.assertNotIn("day", groups["4"])
        self.assertTrue(groups["10"]["steady"])
        self.assertTrue(groups["40"]["steady"])
        self.assertEqual(result["groups"][0]["id"], "10")
        # Places that are hot all year are steady too, with or without an outline.
        places = SteadyPlaces(cells_near(78.0, 22.0) + cells_near(79.0, 22.0))
        with patch("publication_fire_groups.parquet_rows", return_value=points):
            groups = {group["id"]: group for group in fire_groups(db, [Path("day")], NOW, steady=places)["groups"]}
        self.assertEqual({identity for identity, group in groups.items() if group.get("steady")}, {"1", "4", "10"})
        with patch("publication_fire_groups.parquet_rows", return_value=[]):
            self.assertEqual(fire_groups(db, [Path("day")], NOW)["groups"], [])

        # Two sources can give one pass times on both sides of a quarter of an hour.
        one_pass = [point(1, 78.0, 50 + 1 / 60), point(2, 78.0039, 50 - 1 / 60, product="VIIRS_NOAA20_EFIRE"),
                    point(3, 78.0039, 48.3)]
        for points, passes in ((one_pass[:2], 1), (one_pass, 2)):
            with patch("publication_fire_groups.parquet_rows", return_value=points):
                self.assertEqual([group["passes"] for group in fire_groups(db, [Path("day")], NOW)["groups"]], [passes])

    def test_map_formats_carry_optional_point_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            day = root / "day"
            day.mkdir()
            observed = NOW - timedelta(hours=1)
            fields = {field: None for field in POINTS.names}
            fields.update(hotspot_id="41", observed_at=observed, source="firms",
                          longitude=78, latitude=22, tree_cover_share=74, confidence="n",
                          state="Demo State", state_lgd_code="999", frp_mw=18.6,
                          satellite="Synthetic platform", instrument="VIIRS")
            daily(day, iter([
                (observed, 22, 78, "in_tree_cover", "firms", fields),
                (observed, 22, 79, "outside_tree_cover", "firms", None),
            ]))
            map_layers(root, [day], NOW)
            features = read_json(root / "hotspots-24h.geojson")["features"]
            self.assertEqual(len(features), 1)
            props = features[0]["properties"]
            self.assertEqual((props["confidence"], props["state"], props["state_lgd_code"]),
                             ("n", "Demo State", "999"))
            self.assertNotIn("district", props)
            self.assertEqual((props["frp_mw"], props["satellite"], props["instrument"]),
                             (18.6, "Synthetic platform", "VIIRS"))
            with gdal.OpenEx(str(root / "hotspots-7d.fgb"), gdal.OF_VECTOR) as flat:
                feature = flat.GetLayer().GetNextFeature()
                self.assertEqual(feature.GetField("confidence"), "n")
                self.assertEqual(feature.GetField("state_lgd_code"), "999")
                self.assertAlmostEqual(feature.GetField("frp_mw"), 18.6)
                self.assertIsNone(feature.GetField("district"))


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class PublicationIntegration(unittest.TestCase):
    def assert_private_boundary_absent(self, version):
        patterns = [PRIVATE_TOKEN.encode()]
        for coordinate in PRIVATE_VERTEX:
            patterns.extend((str(coordinate).encode(), struct.pack("<d", coordinate), struct.pack(">d", coordinate)))

        def check(payload, name):
            for pattern in patterns:
                self.assertNotIn(pattern, payload, name)

        for path in version.rglob("*"):
            if not path.is_file() or any(part.startswith(".") for part in path.relative_to(version).parts):
                continue
            check(path.read_bytes(), path.name)
            relative = path.relative_to(version)
            if relative.parts[0] in {"areas", "seasons"} and path.suffix == ".json":
                for key in ("geometry", "coordinates", "bbox", "centroid", "bounds"):
                    self.assertNotIn(f'"{key}":'.encode(), path.read_bytes(), path.name)
            if path.suffix == ".gz":
                check(gzip.decompress(path.read_bytes()), path.name)
            if path.suffix in {".geoparquet", ".parquet"}:
                table = pq.read_table(path)
                check(repr(table.to_pylist()).encode(), path.name)
                if "geometry" in table.column_names:
                    for geometry in table["geometry"].to_pylist():
                        check(geometry, path.name)
                        self.assertEqual(from_wkb(geometry).geom_type, "Point")
            if path.suffix == ".fgb":
                with gdal.OpenEx(str(path), gdal.OF_VECTOR) as flat:
                    for feature in flat.GetLayer():
                        self.assertEqual(feature.GetGeometryRef().GetGeometryName(), "POINT")
                        check(feature.GetGeometryRef().ExportToWkb(), path.name)

    def test_versioned_admin_assignments_and_archive_reuse(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            cutoff = NOW.replace(month=2)
            stamp = cutoff - timedelta(hours=1)
            threshold(db, "admin-test")
            db.execute("SELECT ensure_detection_partition('2026-02-01')")
            # Include a detection with no revision from before migration 49.
            inside = insert(db, "admin-inside", stamp, 79, 22, 90)
            db.execute("DELETE FROM fire_map_publish_days WHERE relation = 'detections' AND day = %s", (stamp.date(),))

            def run(moment, version=None):
                return root / "v" / publish(db, root, moment, MASK, POLICY, admin_source_version=version,
                                            day_count=8, month_count=1)

            def map_properties(version):
                return {p["properties"]["hotspot_id"]: p["properties"]
                        for p in read_json(asset(version, "hotspots-24h.geojson"))["features"]}

            baseline = run(cutoff, "synthetic-admin-1")
            self.assertNotIn("state", map_properties(baseline)[str(inside)])
            db.execute(Path("/admin.sql").read_text())
            self.assertEqual(run(cutoff, "unloaded-version"), baseline)
            synthetic_admin_version(db, "synthetic-admin-1", "Demo District")
            synthetic_admin_version(db, "synthetic-admin-2", "Revised Demo District")

            suffix = uuid4().hex
            publisher, enrichment = f"test_publisher_{suffix}", f"test_enrichment_{suffix}"
            for role in (publisher, enrichment):
                db.execute(SQL("CREATE ROLE {}").format(Identifier(role)))
                self.addCleanup(self.drop_admin_test_role, role)
            grants = Path("/admin-runtime-grants.sql").read_text()
            db.execute(grants.replace("fimra_public_publisher", publisher).replace("fimra_public_enrichment", enrichment))
            for role in (publisher, enrichment):
                with database_role(db, role):
                    for table in ("builds", "units", "unit_parts"):
                        self.assertFalse(db.execute("SELECT has_table_privilege(%s, 'SELECT') AS allowed",
                                                    (f"ref_admin.{table}",)).fetchone()["allowed"])
                    self.assertFalse(db.execute("""
                        SELECT has_column_privilege('ref_admin.units', 'geom', 'SELECT') AS allowed
                    """).fetchone()["allowed"])
                    self.assertEqual(db.execute("""
                        SELECT has_function_privilege('ref_admin.place_camera(text,text,integer)', 'EXECUTE') AS allowed
                    """).fetchone()["allowed"], role == publisher)
                    context_privileges = db.execute("""
                        SELECT has_table_privilege('detection_footprint_context', 'SELECT') AS read_context,
                               has_table_privilege('detection_footprint_context', 'INSERT') AS write_context,
                               has_table_privilege('detection_footprint_context_pending', 'DELETE') AS consume_queue
                    """).fetchone()
                    self.assertEqual(context_privileges, {
                        "read_context": True, "write_context": role == enrichment, "consume_queue": role == enrichment,
                    })
                    self.assertTrue(admin_available(db, "synthetic-admin-1"))
                    self.assertFalse(admin_available(db, "unloaded-version"))
                    self.assertEqual(db.execute("""
                        SELECT has_function_privilege(
                            'ref_admin.assign_point(text,double precision[],double precision[])', 'EXECUTE'
                        ) AS allowed
                    """).fetchone()["allowed"], role == enrichment)

            def assign(version):
                with database_role(db, enrichment):
                    while assign_admin_day(db, version) is not None:
                        pass

            assign("synthetic-admin-1")
            with database_role(db, publisher):
                v1 = run(cutoff, "synthetic-admin-1")
            self.assertEqual(map_properties(v1)[str(inside)]["district"], "Demo District")
            with database_role(db, publisher), db.transaction():
                write_agency_observations(db, root / "agency.ndjson.gz", cutoff, *settings(db), MASK, "synthetic-admin-1")
            records = [json.loads(line) for line in gzip.decompress((root / "agency.ndjson.gz").read_bytes()).splitlines()]
            self.assertEqual({(row["state_lgd_code"], row["district_lgd_code"]) for row in records},
                             {(map_properties(v1)[str(inside)]["state_lgd_code"], map_properties(v1)[str(inside)]["district_lgd_code"])})
            self.assertEqual(read_json(root / "areas/latest.json"), read_json(root / "latest.json"))
            self.assertLessEqual(len(gzip.compress((root / "areas/latest.json").read_bytes())), 5_000)
            self.assertEqual(read_json(root / read_json(root / "areas/latest.json")["areas"])["timezone"],
                             "Asia/Kolkata")
            directory = read_json(root / read_json(root / "latest.json")["state_directory"])
            state_summary = read_json(asset(v1, "areas/state/9001/summary.json"))
            self.assertIn([state_summary["place"], *[state_summary["periods"][period]["map_detections"]
                                                     for period in directory["periods"]]], directory["rows"])
            national = read_json(asset(v1, "areas/india/summary.json"))
            self.assertEqual(national["top_districts"]["last_24h"][0][0]["lgd_code"], "9101")
            empty = read_json(asset(v1, "areas/district/9102/summary.json"))
            self.assertEqual(empty["periods"]["season_to_date"]["map_detections"], 0)
            self.assertEqual(empty["place"]["url"], "/places/demo-state-9001/empty-demo-district-9102")
            self.assertEqual(empty["place"]["name_hi"], None)
            west, south, east, north = empty["place"]["map_bounds"]
            self.assertLess(west, PRIVATE_VERTEX[0])
            self.assertLess(south, PRIVATE_VERTEX[1])
            self.assertEqual((east, north), (78.1, 26.1))
            self.assertEqual(state_summary["place"]["map_bounds"], [72.9, 12.9, 85.1, 27.1])
            self.assertEqual(read_json(asset(v1, "areas/search/em.json"))["places"], [empty["place"]])
            self.assert_private_boundary_absent(root / "o")
            self.assert_private_boundary_absent(root / "areas")

            # A newer preferred member lies on the other side of the district.
            alias = insert(db, "admin-standard", stamp, 81, 22, 90, product="VIIRS_NOAA20_SP")
            link(db, alias, stamp, inside, stamp)
            state_only = insert(db, "admin-state-only", stamp, 82, 22, 90)
            outside = insert(db, "admin-outside", stamp, 86, 22, 90)
            with database_role(db, publisher), self.assertRaisesRegex(ValueError, "still preparing archive"):
                run(cutoff, "synthetic-admin-2")
            self.assertEqual(read_json(root / "latest.json")["version"], v1.name)
            assign("synthetic-admin-2")
            # A completed no-match is cached too, and the linked alias has no row.
            saved = db.execute("""
                SELECT detection_id, district_name, state_name, xmin::text
                FROM fire_map_admin_assignments WHERE source_version = %s AND observed_at = %s ORDER BY detection_id
            """, ("synthetic-admin-2", stamp)).fetchall()
            self.assertEqual([(p["detection_id"], p["state_name"], p["district_name"]) for p in saved], [
                (inside, "Demo State", "Revised Demo District"), (state_only, "Demo State", None), (outside, None, None),
            ])
            with database_role(db, publisher):
                v2 = run(cutoff + timedelta(minutes=5), "synthetic-admin-2")
            props = map_properties(v2)
            self.assertEqual(tuple(props[str(inside)][key] for key in ("state", "state_lgd_code", "district", "district_lgd_code")),
                             ("Demo State", "9001", "Revised Demo District", "9101"))
            self.assertIsNone(props[str(state_only)].get("district"))
            self.assertIsNone(props[str(outside)].get("state"))
            metadata = read_json(asset(v2, "rights.json"))
            self.assertEqual(metadata["administrative_assignment"]["source_version"], "synthetic-admin-2")
            self.assertIn("survey_of_india", metadata["datasets"]["hotspot_points"])
            self.assertIn("lgd", metadata["datasets"]["point_changes"])
            self.assertIn("survey_of_india", metadata["datasets"]["area_summaries"])
            self.assertIn("lgd", metadata["datasets"]["season_summaries"])
            self.assertEqual(metadata["datasets"]["place_search"], ["lgd"])
            self.assert_private_boundary_absent(root / "o")
            self.assertEqual({item["op"] for item in changes(v2)}, {"updated", "added"})

            assign("synthetic-admin-2")
            with database_role(db, publisher):
                idle = run(cutoff + timedelta(minutes=10), "synthetic-admin-2")
            self.assertEqual(changes(idle), [])
            for period in ("daily/2026-02-16", "monthly/2026-02"):
                for name in ("points.csv", "README.txt"):
                    self.assertNotEqual(asset(v1, f"{period}/{name}"), asset(v2, f"{period}/{name}"))
                    self.assertEqual(asset(v2, f"{period}/{name}"), asset(idle, f"{period}/{name}"))
                readme = asset(v2, f"{period}/README.txt").read_text()
                self.assertIn("No boundary shapes are published", readme)
                self.assertIn("reported under their former district", readme)

            # A late insert on a previously assigned day only fills its new key.
            late = insert(db, "admin-late", stamp, 79, 22, 90)
            assign("synthetic-admin-2")
            with database_role(db, publisher):
                incremental = run(cutoff + timedelta(minutes=15), "synthetic-admin-2")
            self.assertEqual([item["point"]["hotspot_id"] for item in changes(incremental)], [str(late)])
            for name in ("areas/district/9102/summary.json", "areas/district/9102/seasons/2025.json",
                         "areas/search/em.json", "seasons/2023/summary.json"):
                self.assertEqual(asset(idle, name), asset(incremental, name), name)
            self.assertNotEqual(asset(idle, "areas/district/9101/summary.json"),
                                asset(incremental, "areas/district/9101/summary.json"))
            self.assertEqual(db.execute("""
                SELECT detection_id, district_name, state_name, xmin::text FROM fire_map_admin_assignments
                WHERE source_version = %s AND observed_at = %s AND detection_id <> %s ORDER BY detection_id
            """, ("synthetic-admin-2", stamp, late)).fetchall(), saved)

    @staticmethod
    def drop_admin_test_role(role):
        with database() as db:
            name = Identifier(role)
            db.execute(SQL("DROP OWNED BY {}").format(name))
            db.execute(SQL("DROP ROLE {}").format(name))

    def test_modis_history_keeps_its_own_dates(self):
        old, new = NOW - timedelta(days=27), NOW - timedelta(hours=1)
        with database() as db, db.transaction(force_rollback=True):
            db.execute("SELECT ensure_detection_partition(day) FROM unnest(%s::date[]) day", ([old.date(), new.date()],))
            for name, stamp in (("old", old), ("new", new)):
                db.execute("""
                    INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom)
                    VALUES ('firms', 'MODIS_NRT', %s, 'Aqua', 'MODIS', %s, ST_SetSRID(ST_Point(78, 22), 4326))
                """, ("modis-history-" + name, stamp))
            db.execute("""
                INSERT INTO ingest_runs (kind, source, product, window_start, window_end, started_at, finished_at, status,
                                         fetched_at, latest_observed_at, coverage_key)
                VALUES ('backfill', 'firms', 'MODIS_NRT', %s, %s, %s, %s, 'succeeded', %s, %s, 'fixture')
            """, (old, old + timedelta(days=1), new, new, new, old))
            feed = next(feed for feed in freshness(db, NOW)["feeds"]
                        if (feed["product"], feed["kind"]) == ("MODIS_NRT", "backfill"))
        aqua = next(row for row in feed["satellites"] if row["satellite"] == "Aqua")
        self.assertEqual(aqua["newest_observation_at"], utc_text(old))
        self.assertEqual(aqua["newest_observation_at"], feed["newest_observation_at"])

    def test_migrates_legacy_snapshot_and_collects_unreferenced_assets(self):
        cutoff = NOW.replace(month=1, day=5)

        def clean_fixture():
            with database() as db, db.transaction():
                db.execute("DELETE FROM detections WHERE source_key = 'legacy-layout' AND observed_at = %s",
                           (cutoff - timedelta(hours=1),))
                db.execute("""
                    DELETE FROM ingest_runs WHERE source = 'firms' AND product = 'VIIRS_NOAA20_NRT'
                    AND kind = 'poll' AND started_at = %s AND error_message = 'synthetic failure'
                """, (cutoff,))

        self.addCleanup(clean_fixture)
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            threshold(db, "legacy-layout")
            db.execute("SELECT ensure_detection_partition(%s)", (cutoff.date(),))
            insert(db, "legacy-layout", cutoff - timedelta(hours=1), 79, 22, 85)

            def run(minutes):
                return root / "v" / publish(db, root, cutoff + timedelta(minutes=minutes), MASK, POLICY,
                                             keep=2, day_count=2, month_count=1)

            legacy = run(0)
            pointer = read_json(root / "latest.json")
            manifest = read_json(legacy / "manifest.json")
            fine = {name: (root / manifest["files"].pop(name)["path"]).read_bytes()
                    for name in publisher.FINE_MAP_FILES}
            state_path = legacy / ".state.json"
            old_state = read_json(state_path)
            old_state.pop("fine_days")
            legacy_activity(root / old_state["days"][cutoff.date().isoformat()])
            write_json(state_path, old_state)
            old_names = {}
            for name, info in manifest["files"].items():
                path = legacy / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.hardlink_to(root / info.pop("path"))
                old_names[name] = f"v/{legacy.name}/{name}"
            manifest.pop("asset_layout")
            write_json(legacy / "manifest.json", manifest)
            pointer.pop("asset_layout")
            pointer.pop("daily_points")
            for key, name in (("points_24h", "hotspots-24h.geojson"), ("points_7d", "hotspots-7d.fgb"),
                              ("freshness", "freshness.json"), ("areas", "areas/index.json"), ("rights", "rights.json"),
                              ("state_directory", "areas/states.json"), ("recurrence", INDEX),
                              ("downloads", "downloads.json"), ("changes", "changes.ndjson.gz")):
                pointer[key] = old_names[name]
            pointer["h3"] = {str(r): old_names[f"h3-r{r}.json"] for r in range(3, 7)}
            write_json(root / "latest.json", pointer)
            shutil.rmtree(root / "o")
            poll(db, cutoff, None, False)

            first = run(5)
            adopted = read_json(root / "latest.json")
            self.assertEqual(adopted["asset_layout"], 1)
            self.assertEqual(adopted["map_as_of"], pointer["map_as_of"])
            self.assertEqual(set(adopted["h3"]), set(map(str, range(3, 9))))
            for name, expected in fine.items():
                self.assertEqual(asset(first, name).read_bytes(), expected)
            for level, name in pointer["h3"].items():
                self.assertEqual((root / adopted["h3"][level]).read_bytes(), (root / name).read_bytes())
            state = read_json(first / ".state.json")
            self.assertEqual(state["days"], old_state["days"])
            self.assertEqual(state["months"], old_state["months"])
            self.assertEqual(changes(first), [])
            self.assertEqual(adopted["points_7d_bytes"], (root / adopted["points_7d"]).stat().st_size)
            self.assertTrue((root / pointer["points_24h"]).exists())
            self.assertEqual(sha256(root / pointer["points_24h"]), sha256(root / adopted["points_24h"]))
            second = run(10)
            latest = run(15)
            live = asset(latest, "rights.json")
            old_freshness = asset(first, "freshness.json")
            self.assertEqual(live, asset(second, "rights.json"))
            self.assertTrue(old_freshness.is_file())
            self.assertTrue(legacy.exists())

            start = time.time()
            for elapsed in (GRACE_SECONDS - 1, GRACE_SECONDS + SWEEP_SECONDS,
                            2 * GRACE_SECONDS + SWEEP_SECONDS):
                with patch.object(publisher.time, "time", return_value=start + elapsed):
                    publisher.prune(root, latest.name, 2)
                self.assertTrue(live.is_file())
                if elapsed < 2 * GRACE_SECONDS:
                    self.assertTrue(old_freshness.is_file())
            self.assertFalse(old_freshness.exists())
            self.assertFalse(legacy.exists())
            self.assertTrue(second.exists())

    def test_policy_revisions_and_atomic_retention(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            db.execute("SELECT ensure_detection_partition('2026-01-01')")
            threshold(db)
            anchor = NOW.replace(hour=0) - timedelta(minutes=1)
            other = NOW - timedelta(hours=2)
            primary = insert(db, "nrt", anchor, 79, 21, 60)
            noaa = insert(db, "direct", anchor + timedelta(minutes=1), 79, 21, 62, source="noaa_nodd")
            link(db, noaa, anchor + timedelta(minutes=1), primary, anchor)
            insert(db, "low", other, 80, 22, 20)
            insert(db, "missing", other, 81, 23)
            insert(db, "outside", other, 90, 25, 90)
            fixed = insert(db, "confirmed", other, 75, 15, 95)
            pending = insert(db, "pending", other, 82, 24, 90)
            db.execute("""
                INSERT INTO fixed_heat_sites (grid_x, grid_y, geom, reference_version, share_method_version,
                                              detector_version, evidence, review_status)
                SELECT cell[1], cell[2], geom, 'india-v1', 'test-method', 'test', '{}', review
                FROM (SELECT geom, fixed_heat_cell(geom) AS cell,
                             CASE WHEN id = %s THEN 'confirmed' ELSE 'pending' END AS review
                      FROM detections WHERE id IN (%s, %s)) points
            """, (fixed, fixed, pending))
            poll(db, NOW - timedelta(minutes=10), other, True)
            db.execute("""
                INSERT INTO ingest_runs (kind, source, product, window_start, window_end, finished_at,
                                         status, coverage_key, error_message)
                SELECT 'backfill', 'firms', 'VIIRS_NOAA20_SP', day, day + interval '1 day', now(),
                       'failed', 'synthetic-area-coverage', 'synthetic gap'
                FROM unnest(ARRAY['2024-02-10', '2024-02-15']::timestamptz[]) AS day
            """)

            warmed = []

            def warm_cache(folder, coming):
                # The new files are in place while readers still get the version before.
                self.assertTrue((folder / coming["fire_groups"]).is_file())
                current = folder / "latest.json"
                warmed.append((coming["version"], read_json(current)["version"] if current.is_file() else None))

            def run(cutoff):
                return root / "v" / publish(db, root, cutoff, MASK, POLICY, keep=2, warm_cache=warm_cache,
                                            ogc_url="https://gis.example.test/published/ogc",
                                            enabled_sources={"firms": True, "noaa_nodd": False, "cdse": False,
                                                             "lsasaf": False})

            v1 = run(NOW)
            self.assertEqual(warmed, [(v1.name, None)])
            self.assertEqual(run(NOW), v1)
            pointer = read_json(root / "latest.json")
            self.assertEqual(root / pointer["manifest"], v1 / "manifest.json")
            # A run already in progress makes the next one skip, and an
            # earlier cutoff never replaces a newer map.
            with publisher.publisher_lock(root), self.assertRaises(BlockingIOError):
                run(NOW + timedelta(minutes=5))
            with self.assertRaisesRegex(ValueError, "newer map"):
                run(NOW - timedelta(minutes=15))
            self.assertEqual(read_json(root / "latest.json"), pointer)
            manifest = read_json(v1 / "manifest.json")
            for name, record in manifest["files"].items():
                self.assertEqual(sha256(root / record["path"]), record["sha256"])
            self.assertEqual({path.name for path in v1.iterdir()}, {"manifest.json", ".state.json", ".areas.json", "ogc"})
            self.assertEqual(pointer["ogc"], "ogc")
            self.assertEqual((root / "ogc").resolve(), v1 / "ogc")
            downloads = read_json(root / pointer["downloads"])
            self.assertEqual(downloads, {name: {key: record[key] for key in ("sha256", "bytes")}
                                         for name, record in manifest["files"].items()
                                         if name.startswith(("daily/", "monthly/"))})
            self.assertEqual(manifest["derived_data"]["license"], "CC BY 4.0")

            month = "monthly/2026-01"
            day = "daily/2026-01-15"
            for folder in (day, month):
                readme = f"{folder}/README.txt"
                readme_path = asset(v1, readme)
                record = manifest["files"][readme]
                self.assertEqual(record["bytes"], readme_path.stat().st_size)
                self.assertIn(NOTICE, readme_path.read_text(encoding="utf-8"))
                for name in ("points.geoparquet", "aggregates.parquet"):
                    metadata = pq.read_metadata(asset(v1, f"{folder}/{name}")).metadata
                    self.assertEqual(metadata[b"notice"], NOTICE.encode())
                    self.assertEqual(metadata[b"license"], b"CC BY 4.0")
                    self.assertEqual(metadata[b"license_url"], CC_BY.encode())
                    self.assertEqual(metadata[b"credits_url"], RIGHTS_URL.encode())

            with asset(v1, f"{month}/points.csv").open(newline="", encoding="utf-8") as file:
                csv_rows = list(csv.DictReader(file))
            parquet = pq.ParquetFile(asset(v1, f"{month}/points.geoparquet"))
            rows = parquet.read().to_pylist()
            self.assertEqual([row["hotspot_id"] for row in rows], [str(primary), str(pending)])
            self.assertEqual([row["hotspot_id"] for row in csv_rows], [str(primary), str(pending)])
            self.assertEqual(csv_rows[0]["observed_at"], "2026-01-15T23:59:00Z")
            self.assertIsNone(rows[0]["state_lgd_code"])
            self.assertEqual(len(json.loads(rows[0]["source_records"])), 2)
            self.assertEqual(json.loads(parquet.schema_arrow.metadata[b"geo"])["primary_column"], "geometry")
            self.assertEqual(from_wkb(rows[0]["geometry"]).coords[:], [(79, 21)])
            with gdal.OpenEx(str(asset(v1, "hotspots-7d.fgb")), gdal.OF_VECTOR) as flat:
                self.assertEqual(flat.GetLayer().GetFeatureCount(), 2)
            self.assertEqual(len(read_json(asset(v1, "hotspots-24h.geojson"))["features"]), 2)
            area = read_json(asset(v1, "areas/india/summary.json"))
            for key in ("last_24h", "last_7d", "season_to_date"):
                self.assertEqual(area["periods"][key]["map_detections"], 2)
                self.assertEqual(area["periods"][key]["all_land_detections"], 4)
            coverage = read_json(asset(v1, "seasons/2023/summary.json"))["coverage"]
            self.assertEqual([gap["from"] for gap in coverage["known_source_gaps"]],
                             ["2024-02-10T00:00:00Z", "2024-02-15T00:00:00Z"])
            self.assertTrue(coverage["partial"])
            for resolution in (3, 4, 5, 6):
                agg = read_json(asset(v1, f"h3-r{resolution}.json"))["rows"]
                self.assertEqual(sum(row[-1] for row in agg), 5)
                self.assertEqual(sum(row[-1] for row in agg if row[1] == "in_tree_cover"), 3)
                self.assertEqual(sum(row[-1] for row in agg if row[1] == "unclassified"), 1)
            all_agg = pq.read_table(asset(v1, f"{month}/aggregates.parquet")).to_pylist()
            self.assertEqual(sum(row["count"] for row in all_agg), 20)
            self.assertEqual({change["op"] for change in changes(v1)}, {"added"})

            sp = insert(db, "standard", anchor, 79, 21, 64, product="VIIRS_NOAA20_SP")
            link(db, sp, anchor, primary, anchor)
            second_time = NOW + timedelta(minutes=5)
            original_replace = Path.replace

            def interrupted(path, target):
                if target == root / "latest.json":
                    self.assertEqual(read_json(target), pointer)
                    self.assertTrue((root / pointer["manifest"]).is_file())
                    raise OSError("simulated interruption during pointer swap")
                return original_replace(path, target)

            with patch.object(Path, "replace", interrupted), self.assertRaises(OSError):
                run(second_time)
            self.assertEqual(read_json(root / "latest.json"), pointer)
            self.assertEqual((root / "ogc").resolve(), v1 / "ogc")
            v2 = run(second_time)
            self.assertEqual((root / "ogc").resolve(), v2 / "ogc")
            page = read_json(root / "ogc" / "collections/hotspots-24h/items.geojson")
            self.assertIn(str(primary), {item["id"] for item in page["features"]})
            self.assertEqual([(item["op"], item["point"]["hotspot_id"], item["point"]["product"])
                              for item in changes(v2)], [("updated", str(primary), "VIIRS_NOAA20_SP")])
            poll(db, second_time, None, False)
            # A backoff skip after the failure keeps the feed reported as failed.
            db.execute("""
                INSERT INTO ingest_runs (kind, source, product, window_start, window_end, started_at, finished_at,
                                         status, error_message, error_class, installation_poll)
                VALUES ('poll', 'firms', 'VIIRS_NOAA20_NRT', %s, %s, %s, %s, 'skipped',
                        'source request skipped due to backoff', 'backoff', true)
            """, (second_time - timedelta(days=1), second_time, second_time + timedelta(minutes=1),
                  second_time + timedelta(minutes=1)))
            v3 = run(second_time + timedelta(minutes=5))
            self.assertTrue(v1.exists())
            self.assertTrue(v2.exists())
            self.assertTrue(v3.exists())
            for name in ("daily/2026-01-16/points.csv", "daily/2026-01-16/README.txt", "monthly/2026-01/README.txt"):
                self.assertEqual(asset(v2, name), asset(v3, name))
            freshness = read_json(asset(v3, "freshness.json"))
            self.assertEqual(freshness["enabled_sources"], {"firms": True, "noaa_nodd": False, "cdse": False,
                                                           "lsasaf": False})
            data = freshness["feeds"][0]
            self.assertEqual(data["last_success_at"], "2026-01-16T11:50:00Z")
            self.assertEqual(data["newest_observation_at"], "2026-01-16T10:00:00Z")
            self.assertEqual(data["status"], "failed")
            self.assertEqual(data["known_gaps"][0]["reason"], "poll_failed")
            self.assertEqual(data["satellites"][0]["delay_seconds"], 7800)
            self.assertEqual(read_json(v3 / "manifest.json")["map_as_of"], "2026-01-16T12:05:00Z")
            self.assertEqual(sha256(asset(v3, "hotspots-24h.geojson")), sha256(asset(v2, "hotspots-24h.geojson")))

            threshold(db, "tc80-india-v1", 80)
            classify(db, primary, anchor, 60)
            classify(db, sp, anchor, 64)
            classify(db, pending, other, 90)
            v4 = run(second_time + timedelta(minutes=10))
            self.assertEqual(changes(v4), [{"op": "removed", "hotspot_id": str(primary)}])
            self.assertTrue(v2.exists())
            self.assertEqual(read_json(root / "latest.json")["version"], v4.name)

            # The aliases can cross midnight. An update on the alias day can
            # replace the preferred record in the preceding day's download.
            classify(db, noaa, anchor + timedelta(minutes=1), 62)
            v5 = run(second_time + timedelta(minutes=15))
            self.assertNotEqual(read_json(v5 / ".state.json")["days"]["2026-01-15"],
                                read_json(v4 / ".state.json")["days"]["2026-01-15"])
            self.assertEqual(changes(v5), [])

            tomorrow = run(NOW + timedelta(hours=12, minutes=5))
            self.assertTrue(asset(tomorrow, "daily/2026-01-17/points.csv").is_file())
            self.assertEqual(read_json(tomorrow / "manifest.json")["map_as_of"],
                             read_json(v5 / "manifest.json")["map_as_of"])

            # A pixel on recorded forest counts with little tree cover, and
            # nothing in the files says why. Unknown tree cover still waits.
            low, missing = (db.execute("SELECT id FROM detections WHERE source_key = %s", (key,)).fetchone()["id"]
                            for key in ("low", "missing"))
            db.execute("""
                INSERT INTO detection_recorded_forest
                SELECT id, %s, 'synthetic' FROM unnest(%s::bigint[]) AS id
            """, (other, [low, missing]))
            classify(db, low, other, 20)
            poll(db, NOW + timedelta(hours=12, minutes=6), other, True)
            forest = run(NOW + timedelta(hours=12, minutes=7))
            self.assertEqual([(item["op"], item["point"]["hotspot_id"], item["point"]["tree_cover_share"])
                              for item in changes(forest)], [("added", str(low), 20)])
            self.assertNotIn(str(missing), json.dumps(changes(forest)))
            self.assertNotIn("recorded_forest", json.dumps(changes(forest)))
            # A place that is hot all year never counts, and only its class says so.
            db.execute("INSERT INTO detection_steady_heat VALUES (%s, %s, 'synthetic')", (low, other))
            self.assertEqual(changes(run(NOW + timedelta(hours=12, minutes=8))),
                             [{"op": "removed", "hotspot_id": str(low)}])
            db.execute("DELETE FROM detection_steady_heat")
            self.assertEqual([item["op"] for item in changes(run(NOW + timedelta(hours=12, minutes=9)))], ["added"])
            db.execute("DELETE FROM detection_recorded_forest")
            self.assertEqual(changes(run(NOW + timedelta(hours=12, minutes=10))),
                             [{"op": "removed", "hotspot_id": str(low)}])

            december = NOW.replace(year=2025, month=12, day=31)
            db.execute("SELECT ensure_detection_partition('2025-12-01')")
            insert(db, "older-sentinel", december, 78, 22, 90, source="cdse", product="SLSTR_S3A_FRP")
            insert(db, "newer-sentinel", other, 80, 22, source="cdse", product="SLSTR_S3B_FRP")
            current = run(NOW + timedelta(hours=12, minutes=10))
            published_rights = read_json(asset(current, "rights.json"))
            sentinel = next(item for item in published_rights["upstream"] if item["id"] == "cdse")
            self.assertEqual(sentinel["credit"], "Contains modified Copernicus Sentinel data 2025–2026.")
            manifest = read_json(current / "manifest.json")
            self.assertEqual({key: manifest[key] for key in published_rights}, published_rights)
            for period, year in [("daily/2025-12-31", 2025), ("monthly/2025-12", 2025),
                                 ("daily/2026-01-16", 2026), ("monthly/2026-01", 2026)]:
                readme = asset(current, f"{period}/README.txt").read_text(encoding="utf-8")
                self.assertIn(f"Contains modified Copernicus Sentinel data {year}.", readme)
            self.assertNotIn("modified Copernicus Sentinel data 20",
                             asset(current, "daily/2026-01-17/README.txt").read_text(encoding="utf-8"))


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class RecurrencePublicationIntegration(unittest.TestCase):
    @staticmethod
    def clean_recurrence_fixture(event_id):
        with database() as db, db.transaction():
            db.execute("DELETE FROM fire_event_members WHERE event_id = %s", (event_id,))
            db.execute("DELETE FROM fire_event_revisions WHERE event_id = %s", (event_id,))
            db.execute("DELETE FROM fire_events WHERE event_id = %s", (event_id,))
            db.execute("DELETE FROM ingest_runs WHERE coverage_key = 'synthetic-recurrence'")
            db.execute("""
                DELETE FROM fixed_heat_sites s USING detections d
                WHERE s.geom = d.geom AND d.source_key = 'recurrence-fixed'
            """)
            db.execute("""
                DELETE FROM detection_links l USING detections d
                WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at)
                  AND d.source_key = 'recurrence-snpp-alias'
            """)
            db.execute("DELETE FROM detections WHERE source_key LIKE 'recurrence-%'")

    def test_archive_coverage_grid_and_district(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp)
            event_id = "IN-2023-" + "Z" * 26
            self.addCleanup(self.clean_recurrence_fixture, event_id)
            cutoff = NOW.replace(year=2024)
            december = datetime(2012, 12, 31, 10, tzinfo=UTC)
            january = december + timedelta(days=1)
            july = datetime(2023, 7, 3, 10, tzinfo=UTC)
            winter = datetime(2023, 12, 8, 10, tzinfo=UTC)
            snpp, noaa20, noaa21 = "VIIRS_SNPP_SP", "VIIRS_NOAA20_SP", "VIIRS_NOAA21_SP"
            threshold(db, f"recurrence-test-{uuid4().hex}")
            for stamp in (december, january, july, winter):
                db.execute("SELECT ensure_detection_partition(%s)", (stamp.date(),))
            earliest = insert(db, "recurrence-snpp", december, 78, 21, 51, product=snpp)
            alias = insert(db, "recurrence-snpp-alias", december, 78, 21, 53, product="VIIRS_SNPP_NRT")
            link(db, alias, december, earliest, december)
            insert(db, "recurrence-same-season", january, 78, 21, 100, product=snpp)
            insert(db, "recurrence-outside-season", july, 79, 22, 70, product=noaa21)
            insert(db, "recurrence-low", winter, 75, 21, 49, product=noaa21)
            insert(db, "recurrence-unknown", winter, 75, 22, product=noaa21)
            insert(db, "recurrence-outside-mask", winter, 89, 22, 90, product=noaa21)
            insert(db, "recurrence-modis", winter, 75, 22, 90, product="MODIS_SP")
            insert(db, "recurrence-live-only", winter + timedelta(days=1), 76, 22, 90, product=noaa21)
            fixed = insert(db, "recurrence-fixed", winter, 76, 21, 90, product=noaa21)
            stationary = insert(db, "recurrence-stationary", winter, 76, 23, 90, product=noaa21)
            db.execute("""
                INSERT INTO fixed_heat_sites (grid_x, grid_y, geom, reference_version, share_method_version,
                                              detector_version, evidence, review_status)
                SELECT (fixed_heat_cell(geom))[1], (fixed_heat_cell(geom))[2], geom, 'india-v1',
                       'test-method', 'test', '{}', 'confirmed' FROM detections WHERE id = %s AND observed_at = %s
            """, (fixed, winter))
            for stamp, product in ((december, snpp), (january, snpp), (july, noaa21), (winter, noaa21),
                                   (datetime(2018, 1, 1, tzinfo=UTC), noaa20), (winter, noaa20)):
                day = stamp.replace(hour=0)
                end = day + timedelta(days=1)
                db.execute("""
                    INSERT INTO ingest_runs (kind, source, product, window_start, window_end,
                                             started_at, finished_at, fetched_at, status, coverage_key)
                    VALUES ('backfill', 'firms', %s, %s, %s, %s, %s, %s, 'succeeded', 'synthetic-recurrence')
                """, (product, day, end, end, end, end))
            db.execute(Path("/admin.sql").read_text())
            admin = f"synthetic-recurrence-{uuid4().hex}"
            synthetic_admin_version(db, admin, "Demo Recurrence District")
            # These fixtures were inserted with revision triggers already installed.
            db.execute("INSERT INTO fire_map_admin_versions (source_version) VALUES (%s)", (admin,))
            while assign_admin_day(db, admin) is not None:
                pass

            def run(minutes):
                return root / "v" / publish(db, root, cutoff + timedelta(minutes=minutes), MASK, POLICY,
                                             day_count=1, month_count=1, admin_source_version=admin)

            before = run(0)
            self.assertEqual(read_json(asset(before, INDEX))["india"], {"seasons": 2, "years": 3})
            with db.transaction():
                db.execute("""
                    INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
                    VALUES (%s, 'reference-v1', %s, 1)
                """, (event_id, "0" * 64))
                db.execute("""
                    INSERT INTO fire_event_revisions
                        (event_id, revision, summary, changed_fields, reason, input_watermark)
                    VALUES (%s, 1, '{"tier":"persistent_stationary_heat","lineage_state":"current"}',
                            ARRAY['tier'], 'initial', '{}')
                """, (event_id,))
                db.execute("""
                    INSERT INTO fire_event_members VALUES ('reference-v1', %s, %s, %s, %s, %s)
                """, (stationary, winter, stationary, winter, event_id))

            version = run(5)
            index = read_json(asset(version, INDEX))
            self.assertEqual(index["india"], {"seasons": 1, "years": 3})
            self.assertEqual(index["coverage"], {
                "first_year": 2012, "last_year": 2023,
                "satellites_by_year": {"2012": ["Suomi NPP"], "2013": ["Suomi NPP"], "2018": ["NOAA-20"],
                                       "2023": ["NOAA-20", "NOAA-21"]},
                "seasons": [
                    {"id": 2012, "label": "2012-13", "first_day": "2012-12-31", "last_day": "2013-01-02",
                     "complete": False, "status": "partial"},
                    {"id": 2017, "label": "2017-18", "first_day": "2018-01-01", "last_day": "2018-01-02",
                     "complete": False, "status": "partial"},
                    {"id": 2023, "label": "2023-24", "first_day": "2023-12-08", "last_day": "2023-12-09",
                     "complete": False, "status": "in progress"},
                ],
                "complete_seasons": 0,
            })
            district = DISTRICT.format(lgd="9101")
            self.assertEqual(read_json(asset(version, district)), {
                "name": "Demo Recurrence District", "state_name": "Demo State", "lgd_code": "9101",
                "state_lgd_code": "9001", "seasons": 1, "years": 3, "coverage": INDEX, "rights": "rights.json",
            })
            self.assertEqual(read_json(asset(version, DISTRICT.format(lgd="9102")))["years"], 0)
            with gdal.OpenEx(str(asset(version, TILES)), gdal.OF_VECTOR) as grid:
                features = grid.GetLayerByName("recurrence")
                self.assertEqual({(f.GetField("years"), f.GetField("seasons")) for f in features}, {(2, 1), (1, 0)})
            self.assertEqual(read_json(root / "latest.json")["recurrence"], str(asset(version, INDEX).relative_to(root)))
            manifest = read_json(version / "manifest.json")
            self.assertIn("lgd", manifest["datasets"]["recurrence_districts"])
            self.assertNotIn("survey_of_india", manifest["datasets"]["recurrence_grid"])
            unchanged = run(10)
            for name in (TILES, INDEX, district):
                self.assertEqual(sha256(asset(version, name)), manifest["files"][name]["sha256"])
                self.assertEqual(asset(version, name), asset(unchanged, name))


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-benchmark", "optional scale benchmark")
class PublicationBenchmark(unittest.TestCase):
    def test_benchmark(self):
        with tempfile.TemporaryDirectory(dir="/exports") as tmp, database() as db:
            threshold(db)
            root = Path(tmp)
            db.execute("SET TIME ZONE 'UTC'")
            db.execute("SELECT setseed(0.13)")
            # Both rows come from one CTE. Skip normal ingest triggers
            # and FK checks while loading this disposable benchmark data.
            db.execute("SET session_replication_role = replica")
            db.execute("SET synchronous_commit = off")
            period = 1000
            per_day = 7000
            first = NOW.replace(hour=0) - timedelta(days=period - 1)
            started = time.monotonic()
            for offset in range(0, period, 10):
                start = first + timedelta(days=offset)
                end = start + timedelta(days=10)
                with db.transaction():
                    db.execute("SELECT ensure_detection_partition(%s)", (start.date(),))
                    db.execute("SELECT ensure_detection_partition(%s)", ((end - timedelta(days=1)).date(),))
                    db.execute("""
                        WITH added AS (
                            INSERT INTO detections (source, product, source_key, satellite, instrument,
                                                    observed_at, geom, frp_mw)
                            SELECT 'firms', 'VIIRS_NOAA20_SP', t::text || ':' || i, 'N20', 'VIIRS',
                                   t + (i %% 720) * interval '1 minute',
                                   ST_SetSRID(ST_Point(
                                       76 + (i %% 40) * 0.08 + random() * 0.12,
                                       17 + (i %% 21) * 0.09 + random() * 0.12), 4326), 5 + i %% 23
                            FROM generate_series(%s::timestamptz, %s::timestamptz - interval '1 day',
                                                 interval '1 day') t
                            CROSS JOIN generate_series(1, %s) i
                            RETURNING id, observed_at
                        )
                        INSERT INTO detection_enrichment (detection_id, observed_at, tree_cover_share,
                            reference_version, share_method_version, in_tree_cover, threshold_version)
                        SELECT id, observed_at, CASE WHEN id %% 10 = 0 THEN 80 ELSE 20 END,
                               'india-v1', 'test-method', id %% 10 = 0, 'tc50-india-v1'
                        FROM added
                    """, (start, end, per_day))
                if (offset + 10) % 200 == 0:
                    print(f"Loaded {(offset + 10) * per_day:,} observations", flush=True)
            db.execute("SET session_replication_role = origin")
            db.execute("SET synchronous_commit = on")
            print(f"Seeded {period * per_day:,} observations in {time.monotonic() - started:.1f}s", flush=True)

            def cycle(label, now):
                timings = {}
                refresh_areas = publisher.refreshed_cache
                build_areas = publisher.write_areas

                @contextmanager
                def timed_cache(*args, **kwargs):
                    start = time.monotonic()
                    with refresh_areas(*args, **kwargs) as cache:
                        timings["area_cache_s"] = round(time.monotonic() - start, 2)
                        yield cache

                def timed_areas(*args, **kwargs):
                    start = time.monotonic()
                    result = build_areas(*args, **kwargs)
                    timings["area_files_s"] = round(time.monotonic() - start, 2)
                    return result

                started = time.monotonic()
                with patch.multiple(publisher, refreshed_cache=timed_cache, write_areas=timed_areas):
                    version = publish(db, root, now, MASK, POLICY, keep=3)
                seconds = time.monotonic() - started
                manifest = read_json(root / "v" / version / "manifest.json")
                files = manifest["files"]
                metrics = {kind: sum(value["bytes"] for name, value in files.items() if name.startswith(kind))
                           for kind in ("daily/", "monthly/", "h3-", "hotspots-24h", "hotspots-7d", "changes.")}
                sizes = {}
                for path in root.rglob("*"):
                    if path.is_file():
                        stat = path.stat()
                        sizes[stat.st_ino] = stat.st_blocks * 512
                print(f"{label}: {seconds:.2f}s, {timings}, bytes {metrics}, gzip {manifest['map_budget']}, "
                      f"allocated bytes {sum(sizes.values())}", flush=True)

            cycle("initial", NOW)
            with db.transaction():
                for i in range(100):
                    insert(db, f"next:{i}", NOW, 79 + i / 1000, 21, 80 if i % 10 == 0 else 20)
            cycle("new poll (100 detections)", NOW + timedelta(minutes=5))
            cycle("idle tick", NOW + timedelta(minutes=10))
