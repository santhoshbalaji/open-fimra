"""Synthetic raster, pixel geometry, and shared detection enrichment tests."""

import json
import os
import tempfile
import unittest
from contextlib import contextmanager, nullcontext
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import psycopg
import shapely
from osgeo import gdal, osr
from psycopg.rows import dict_row
from shapely.geometry import box

import crop_share
from calibrate_tree_cover import calibrate, output_directory
from detection_enrichment import (
    active_threshold,
    bootstrap_batch,
    footprint_batch,
    open_reference,
    set_threshold,
    share_batch,
)
from fixed_heat import find_sites
from context_raster import CLASSES, LAND_COVER, METRIC_CRS, ContextRasters
from footprint_raster import TREE, tree_cover_share
from pixel_footprints import FOOTPRINT_VERSION, pixel_footprint
from place_marks import RecordedForest, SteadyHeat, backfill
from steady_heat import CELL_METRES, GRID


def make_raster(path, values, transform):
    gdal.UseExceptions()
    path.parent.mkdir(parents=True, exist_ok=True)
    height, width = values.shape
    raster = gdal.GetDriverByName("GTiff").Create(str(path), width, height, 1, gdal.GDT_Byte)
    with raster:
        raster.SetGeoTransform(transform)
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(4326)
        crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        raster.SetSpatialRef(crs)
        band = raster.GetRasterBand(1)
        band.SetNoDataValue(255)
        band.WriteArray(values)


class FootprintTests(unittest.TestCase):
    def test_scan_track_and_rotation(self):
        # 0.2's centre and outer-edge samples, compared to independent WGS 84
        # scales in metres per degree at 20° latitude.
        for scan, track in ((386, 360), (823, 790)):
            footprint, method = pixel_footprint(80, 20, "VIIRS", "VIIRS_NOAA20_SP", scan, track, None)
            west, south, east, north = footprint.bounds
            self.assertEqual(method, "axis-aligned-measured")
            self.assertAlmostEqual((east - west) * 104647.09, scan, places=2)
            self.assertAlmostEqual((north - south) * 110704.29, track, places=2)
            turned, method = pixel_footprint(80, 20, "VIIRS", "VIIRS_NOAA20_SP", scan, track, 0)
            west, south, east, north = turned.bounds
            self.assertEqual(method, "scan-azimuth-measured")
            self.assertAlmostEqual((east - west) * 104647.09, track, places=2)
            self.assertAlmostEqual((north - south) * 110704.29, scan, places=2)
        for instrument, size in (("VIIRS", 375), ("MODIS", 1000), ("SLSTR", 1000)):
            nominal, method = pixel_footprint(80, 20, instrument, instrument, None, 0, None)
            self.assertEqual(method, "axis-aligned-nominal")
            self.assertAlmostEqual((nominal.bounds[2] - nominal.bounds[0]) * 104647.09, size, places=2)
        wrapped, _ = pixel_footprint(179.9999, 20, "MODIS", "MODIS_SP", None, None, None)
        self.assertTrue(wrapped.is_valid)
        self.assertEqual(len(wrapped.geoms), 2)

    def test_area_weighting_and_no_data(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / TREE
            make_raster(path, np.array([[0, 100], [50, 255]], dtype=np.uint8), (0, 1, 0, 2, 0, -1))
            with gdal.Open(str(path)) as raster:
                footprint = box(0.5, 1, 1.25, 2)
                for rectangle in (False, True):
                    self.assertAlmostEqual(tree_cover_share(raster, footprint, rectangle=rectangle), 100 / 3)
                    self.assertIsNone(tree_cover_share(raster, box(0.5, 0.5, 1.25, 2), rectangle=rectangle))
                    self.assertIsNone(tree_cover_share(raster, box(-0.1, 1, 1.25, 2), rectangle=rectangle))

    def test_crop_share_follows_a_rotated_footprint(self):
        gdal.UseExceptions()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            line = crop_reference(root, "land-v1")
            with ContextRasters(root, "land-v1") as rasters:
                edge = rasters.project(shapely.to_wkb(box(line, 20.0, line + .02, 20.02))).bounds[0]
                shares = {}
                for azimuth in (None, 12, 45):
                    shape, method = pixel_footprint(line - .0008, 20.012, "VIIRS", "VIIRS_NOAA20_SP", 700, 380, azimuth)
                    metric = rasters.project(shapely.to_wkb(shape))
                    west, south, _, north = metric.bounds
                    expected = metric.intersection(box(west, south, edge, north)).area / metric.area
                    row = {"land_cover_shares": None, "footprint": shapely.to_wkb(shape), "footprint_method": method}
                    values, stored = crop_share.shares(rasters, row)
                    self.assertFalse(stored)
                    self.assertAlmostEqual(values["crop_share"], expected, places=4)
                    self.assertAlmostEqual(values["mapped_share"], 1)
                    shares[azimuth] = values["crop_share"]
                self.assertGreater(max(shares.values()) - min(shares.values()), .02)
                # A pixel over the edge of the map is not fully mapped.
                outside, method = pixel_footprint(line - .0415, 20.012, "VIIRS", "VIIRS_NOAA20_SP", 700, 380, 12)
                values, _ = crop_share.shares(rasters, {"land_cover_shares": None, "footprint": shapely.to_wkb(outside),
                                                       "footprint_method": method})
                self.assertLess(values["mapped_share"], .99)

    def test_output_directory_rejects_git_worktree(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".git").touch()
            with self.assertRaisesRegex(ValueError, "outside the repository"):
                output_directory(root / "reports")


def crop_reference(root, version, crop=10_000):
    """Write land cover that is cropland west of a grid line. Return the longitude of the line."""
    path = root / "context" / version
    path.mkdir(parents=True)
    (path / "manifest.json").write_text(json.dumps({"version": version, "schema_version": 1}))
    metric, wgs84 = osr.SpatialReference(), osr.SpatialReference()
    metric.ImportFromEPSG(METRIC_CRS)
    wgs84.ImportFromEPSG(4326)
    wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    x, y, _ = osr.CoordinateTransformation(wgs84, metric).TransformPoint(80.030, 20.012)
    cover = np.zeros((len(CLASSES), 80, 80), dtype=np.uint16)
    cover[CLASSES.index(40), :, :40], cover[CLASSES.index(20), :, 40:] = crop, 10_000
    for name, step, values, nodata, kind in (
        (LAND_COVER, 100, cover, None, gdal.GDT_UInt16),
        ("terrain.tif", 90, np.zeros((3, 80, 80), dtype=np.int16), -32768, gdal.GDT_Int16),
    ):
        with gdal.GetDriverByName("GTiff").Create(str(path / name), 80, 80, len(values), kind) as raster:
            raster.SetGeoTransform((x - 4000, step, 0, y + 4000, 0, -step))
            raster.SetSpatialRef(metric)
            for band in range(1, len(values) + 1):
                if nodata is not None:
                    raster.GetRasterBand(band).SetNoDataValue(nodata)
            raster.WriteArray(values)
    return 80.030


@contextmanager
def synthetic_reference():
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for version, shares in (("fixture-v1", (5, 30, 90)), ("fixture-v2", (15, 45, 95))):
            cover = np.full((30, 60), shares[1], dtype=np.uint8)
            cover[:, :15], cover[:, 45:] = shares[0], shares[2]
            make_raster(root / version / TREE, cover, (80, 0.001, 0, 20.030, 0, -0.001))
            (root / version / "manifest.json").write_text(json.dumps({"version": version}))
        (root / "current").write_text("fixture-v1\n")
        yield root


@unittest.skipUnless(os.environ.get("FIMRA_ENRICHMENT_TEST") == "1", "requires a migrated test database")
class EnrichmentIntegrationTests(unittest.TestCase):
    def add(self, conn, when, lon, key, source="firms", product="VIIRS_NOAA20_SP", instrument="VIIRS"):
        return conn.execute("""
            INSERT INTO detections (source, product, instrument, source_key, satellite, observed_at, geom, scan_m, track_m)
            VALUES (%s, %s, %s, %s, 'N20', %s, ST_SetSRID(ST_Point(%s, 20.012), 4326), 386, 360)
            RETURNING id
        """, (source, product, instrument, f"synthetic:{key}", when, lon)).fetchone()["id"]

    def test_full_workflow(self):
        with (
            psycopg.connect(autocommit=True, row_factory=dict_row, options="-c TimeZone=UTC") as conn,
            conn.transaction(force_rollback=True),
            synthetic_reference() as root,
        ):
            for month in range(1, 13):
                conn.execute("SELECT ensure_detection_partition(%s)", (date(2080, month, 1),))

            # Simulate an archive row written before migration, as well as
            # rows observed immediately through the incremental queue.
            legacy = self.add(conn, date(2080, 1, 9), 80.025, "legacy")
            conn.execute("DELETE FROM detection_enrichment WHERE detection_id = %s", (legacy,))
            conn.execute("""
                UPDATE detection_enrichment_bootstrap SET through_id = %s, last_id = %s, complete = false
            """, (legacy, legacy - 1))
            kiln = self.add(conn, date(2080, 1, 3), 80.010, "kiln-jan")
            for month in range(2, 13):
                self.add(conn, date(2080, month, 3), 80.010, f"kiln-{month}")
            # A seasonal cluster with low shares for 12 days also needs
            # off-season evidence. The forest cluster has high shares.
            for day in range(1, 13):
                self.add(conn, date(2080, 4, day), 80.005, f"seasonal-open-{day}")
                self.add(conn, date(2080, 4, day), 80.050, f"seasonal-forest-{day}")
            native = self.add(conn, date(2080, 1, 4), 80.025, "meteosat",
                              source="lsasaf", product="SEVIRI_IODC_FRP", instrument="SEVIRI")
            conn.execute("""
                INSERT INTO lsasaf_footprints (detection_id, slot, line, pixel, footprint)
                VALUES (%s, '2080-01-04', 1, 1, ST_MakeEnvelope(80.020, 20.010, 80.030, 20.020, 4326))
            """, (native,))
            awaiting_native = self.add(conn, date(2080, 2, 4), 80.025, "awaiting-meteosat-footprint",
                                       source="lsasaf", product="SEVIRI_IODC_FRP", instrument="SEVIRI")
            missing = self.add(conn, date(2080, 1, 7), 80.0, "no-data")
            while bootstrap_batch(conn, 3):
                pass
            self.assertFalse(bootstrap_batch(conn, 3))
            self.assertEqual(footprint_batch(conn, 5), 5)
            footprints = 5
            while result := footprint_batch(conn, 5):
                footprints += result
            self.assertEqual(footprints, 39)
            self.assertEqual(footprint_batch(conn, 5), 0)
            self.assertIsNone(conn.execute("""
                SELECT footprint_method FROM detection_enrichment WHERE detection_id = %s
            """, (awaiting_native,)).fetchone()["footprint_method"])
            self.assertTrue(conn.execute("""
                SELECT ST_Equals(v.footprint, f.footprint) AS equal
                FROM shared_detection_enrichment v JOIN lsasaf_footprints f USING (detection_id)
                WHERE v.detection_id = %s AND footprint_method = 'lsasaf-native'
            """, (native,)).fetchone()["equal"])

            version, opened = open_reference(root)
            with opened as raster:
                self.assertIsNone(active_threshold(conn, version))
                shares = 0
                while result := share_batch(conn, raster, version, None, 7):
                    shares += result
                self.assertEqual(shares, 39)
                self.assertEqual(share_batch(conn, raster, version, None, 7), 0)
                row = conn.execute("SELECT * FROM detection_enrichment WHERE detection_id = %s",
                                   (missing,)).fetchone()
                self.assertIsNone(row["tree_cover_share"])
                self.assertEqual(row["reference_version"], "fixture-v1")

                begin, end = date(2080, 1, 1), date(2081, 1, 1)
                # The outer integration transaction keeps its own synthetic
                # rows visible while the report's queries run via savepoints.
                args = SimpleNamespace(start=begin, until=end, output_dir=root / "reports", sample_size=100)
                report = calibrate(conn, raster, version, args)
                self.assertEqual(report["overall"]["total"], 38)
                self.assertEqual(report["overall"]["no_data"], 1)
                self.assertEqual(report["by_month"]["2080-04"]["at_or_above"]["50"], 12)
                self.assertEqual(report["by_satellite"]["N20"]["total"], 38)
                self.assertEqual(report["recommendation"]["threshold"], 50)
                self.assertEqual(json.loads((args.output_dir / "tree-cover-calibration.json").read_text())
                                 ["size_sensitivity"]["compared"], 37)
                self.assertIn("Tree cover (ESA WorldCover 2021)",
                              (args.output_dir / "tree-cover-calibration.md").read_text())

                set_threshold(conn, version, "fixture-threshold", 30)
                threshold = active_threshold(conn, version)
                # Classification-only updates can run without raster access.
                self.assertEqual(share_batch(conn, None, version, threshold, 100), 39)
                self.assertEqual(share_batch(conn, None, version, threshold, 100), 0)
                row = conn.execute("SELECT * FROM shared_detection_enrichment WHERE detection_id = %s",
                                   (legacy,)).fetchone()
                self.assertAlmostEqual(row["tree_cover_share"], 30)
                self.assertTrue(row["in_tree_cover"])
                self.assertEqual(row["threshold_version"], "fixture-threshold")
                with self.assertRaisesRegex(ValueError, "different settings"):
                    set_threshold(conn, version, "fixture-threshold", 31)

                self.assertEqual(find_sites(conn, version, begin, end, list(range(7, 13)), 10), 1)
                site = conn.execute("SELECT * FROM fixed_heat_sites WHERE active").fetchone()
                self.assertEqual(site["review_status"], "pending")
                self.assertEqual(site["evidence"]["observation_days"], 12)
                self.assertEqual(site["evidence"]["off_season_observed_months"], 6)
                self.assertFalse(conn.execute("""
                    SELECT fixed_heat_source FROM shared_detection_enrichment WHERE detection_id = %s
                """, (kiln,)).fetchone()["fixed_heat_source"])
                conn.execute("UPDATE fixed_heat_sites SET review_status = 'confirmed' WHERE active")
                self.assertEqual(find_sites(conn, version, begin, end, list(range(7, 13)), 10), 1)
                self.assertTrue(conn.execute("""
                    SELECT fixed_heat_source FROM shared_detection_enrichment WHERE detection_id = %s
                """, (kiln,)).fetchone()["fixed_heat_source"])

                added = self.add(conn, date(2080, 12, 7), 80.050, "new")
                self.assertEqual(footprint_batch(conn, 5), 1)
                self.assertEqual(share_batch(conn, raster, version, threshold, 5), 1)
                row = conn.execute("SELECT in_tree_cover FROM shared_detection_enrichment WHERE detection_id = %s",
                                   (added,)).fetchone()
                self.assertTrue(row["in_tree_cover"])

                # Recorded forest covers the kiln column. A new pixel there is
                # marked with its share, and a backfill marks the past ones.
                grid = np.zeros((30, 60), dtype=np.uint8)
                grid[:, :15] = 100
                make_raster(root / "forest-v1.tif", grid, (80, 0.001, 0, 20.030, 0, -0.001))
                forest = RecordedForest(root / "forest-v1.tif")

                def marked():
                    return {r["detection_id"]: r["layer_version"] for r in conn.execute(
                        "SELECT detection_id, layer_version FROM detection_recorded_forest")}

                inside = self.add(conn, date(2080, 12, 8), 80.010, "new-in-forest")
                outside = self.add(conn, date(2080, 12, 8), 80.050, "new-outside")
                self.assertEqual(footprint_batch(conn, 5), 2)
                self.assertEqual(share_batch(conn, raster, version, threshold, 5, [forest]), 2)
                self.assertEqual(marked(), {inside: "forest-v1"})
                self.assertFalse(conn.execute("SELECT in_tree_cover FROM detection_enrichment WHERE detection_id = %s",
                                              (inside,)).fetchone()["in_tree_cover"])

                def replay(layer):
                    backfill(conn, [layer], date(2080, 1, 1), date(2081, 1, 1), 0, lambda *_, **__: nullcontext())
                    return marked()

                past = replay(forest)
                self.assertIn(kiln, past)
                self.assertTrue(past.keys().isdisjoint({legacy, native, missing, added, outside}))
                self.assertEqual(replay(forest), past)
                # A new layer that moves the forest takes the old marks away.
                make_raster(root / "forest-v2.tif", np.fliplr(grid), (80, 0.001, 0, 20.030, 0, -0.001))
                moved = replay(RecordedForest(root / "forest-v2.tif"))
                self.assertTrue(moved.keys().isdisjoint(past))
                self.assertEqual({moved[added], moved[outside]}, {"forest-v2"})

                # A steady place around the new pixel marks it in both ways too.
                x, y = (int(value // CELL_METRES) for value in GRID.transform(80.050, 20.015))
                (root / "steady-v1.json").write_text(json.dumps({"cells": [
                    [x + dx, y + dy] for dx in range(-2, 3) for dy in range(-4, 5)]}))
                steady = SteadyHeat(root / "steady-v1.json")

                def hot():
                    return {r["detection_id"]: r["layer_version"] for r in conn.execute(
                        "SELECT detection_id, layer_version FROM detection_steady_heat")}

                newest = self.add(conn, date(2080, 12, 9), 80.050, "new-steady")
                self.assertEqual(footprint_batch(conn, 5), 1)
                self.assertEqual(share_batch(conn, raster, version, threshold, 5, [forest, steady]), 1)
                self.assertEqual(hot(), {newest: "steady-v1"})
                replay(steady)
                self.assertEqual(hot()[outside], "steady-v1")
                self.assertTrue(hot().keys().isdisjoint({kiln, inside, missing}))
                (root / "steady-v2.json").write_text('{"cells": []}')
                replay(SteadyHeat(root / "steady-v2.json"))
                self.assertEqual(hot(), {})
                conn.execute("DELETE FROM detections WHERE id = ANY(%s)", ([inside, outside, newest],))
                self.assertNotIn(outside, marked())

            (root / "current").write_text("fixture-v2\n")
            version, opened = open_reference(root / "current")
            with opened as raster:
                threshold = active_threshold(conn, version)
                self.assertIsNone(threshold)
                self.assertEqual(share_batch(conn, raster, version, threshold, 100), 40)
                self.assertEqual(share_batch(conn, raster, version, threshold, 100), 0)
                row = conn.execute("SELECT * FROM shared_detection_enrichment WHERE detection_id = %s",
                                   (kiln,)).fetchone()
                self.assertAlmostEqual(row["tree_cover_share"], 15)
                self.assertIsNone(row["in_tree_cover"])
                self.assertEqual(row["reference_version"], "fixture-v2")
                self.assertFalse(row["fixed_heat_source"])

            version, opened = open_reference(root / "fixture-v1")
            with opened as raster:
                threshold = active_threshold(conn, version)
                self.assertEqual(share_batch(conn, raster, version, threshold, 100), 40)
                self.assertEqual(share_batch(conn, raster, version, threshold, 100), 0)

    def test_crop_share_of_new_and_past_pixels(self):
        with (
            psycopg.connect(autocommit=True, row_factory=dict_row, options="-c TimeZone=UTC") as conn,
            conn.transaction(force_rollback=True),
            synthetic_reference() as root,
        ):
            conn.execute("SELECT ensure_detection_partition('2080-01-01')")
            conn.execute("UPDATE detection_enrichment_bootstrap SET complete = true")
            forest_grid = np.full((30, 60), 100, dtype=np.uint8)
            make_raster(root / "forest-v1.tif", forest_grid, (80, 0.001, 0, 20.030, 0, -0.001))
            forest = RecordedForest(root / "forest-v1.tif")
            west = crop_reference(root, "land-v1")
            version, opened = open_reference(root)
            day = date(2080, 1, 3)
            with opened as raster, ContextRasters(root, "land-v1") as context:
                live = crop_share.live_source(conn, context, "land-v1")
                self.assertEqual(live, (context, "land-v1"))
                self.assertIsNone(crop_share.live_source(conn, None, None))

                def enrich(crops):
                    self.assertGreater(footprint_batch(conn, 100), 0)
                    return share_batch(conn, raster, version, None, 100, [forest], crops)

                def stored():
                    return {row["detection_id"]: row for row in conn.execute("SELECT * FROM detection_crop_share")}

                # The raster is cropland west of this longitude. The tree cover is below half here.
                field = self.add(conn, day, 80.020, "crop-field")
                half = self.add(conn, day, west, "crop-half")
                trees = self.add(conn, day, 80.050, "crop-trees")
                coarse = self.add(conn, day, 80.020, "crop-modis", product="MODIS_NRT", instrument="MODIS")
                self.assertEqual(enrich(live), 4)
                rows = stored()
                self.assertEqual(set(rows), {field, half})
                self.assertAlmostEqual(rows[field]["crop_share"], 1)
                self.assertAlmostEqual(rows[field]["mapped_share"], 1)
                self.assertAlmostEqual(rows[half]["crop_share"], .5, places=3)
                self.assertEqual((rows[half]["reference_version"], rows[half]["footprint_version"]),
                                 ("land-v1", FOOTPRINT_VERSION))

                # A worker without the table's grants goes on, and the job fills the gap.
                past = [self.add(conn, day, 80.020 + n / 10_000, f"crop-past-{n}") for n in range(3)]
                self.assertEqual(enrich(None), 3)
                self.assertTrue(stored().keys().isdisjoint(past))
                known = json.dumps({"40": .7, "10": .2, "unmapped": .1})
                conn.execute("""
                    INSERT INTO detection_footprint_context
                        (detection_id, observed_at, reference_version, footprint_version, elevation_coverage,
                         slope_coverage, land_cover_shares, fixed_heat_catalog_sha256)
                    VALUES (%s, %s, 'land-v1', %s, 0, 0, %s, sha256(''))
                """, (past[1], day, FOOTPRINT_VERSION, known))
                with patch("crop_share.time.sleep"), patch("builtins.print"):
                    run = dict(limit=2, rate=1000)
                    self.assertEqual(crop_share.backfill(conn, context, "land-v1", max_rows=4, **run)[0], 4)
                    crop_share.backfill(conn, context, "land-v1", after_id=max(past) - 1, **run)
                    crop_share.backfill(conn, context, "land-v1", **run)
                    self.assertEqual(set(stored()), {field, half, *past})
                    # The land cover that a fire page already has is used as it is.
                    self.assertAlmostEqual(stored()[past[1]]["crop_share"], .7)
                    self.assertAlmostEqual(stored()[past[1]]["mapped_share"], .9)
                    self.assertEqual(crop_share.backfill(conn, context, "land-v1", **run)[1], 0)
                    # Another reference replaces the shares.
                    crop_reference(root, "land-v2", crop=0)
                    with ContextRasters(root, "land-v2") as changed:
                        self.assertEqual(crop_share.backfill(conn, changed, "land-v2", **run)[1], 5)
                self.assertEqual({row["crop_share"] for row in stored().values()}, {0})
                conn.execute("DELETE FROM detections WHERE id = %s", (field,))
                self.assertNotIn(field, stored())

    def test_crop_job_waits_for_a_busy_database(self):
        calls = []

        def step():
            calls.append(1)
            if len(calls) < 3:
                raise psycopg.errors.LockNotAvailable("synthetic")
            return "done"

        with patch("crop_share.time.sleep") as sleep, patch("builtins.print"):
            self.assertEqual(crop_share.patiently(step), "done")
            self.assertEqual(sleep.call_count, 2)
            with self.assertRaises(psycopg.errors.LockNotAvailable):
                crop_share.patiently(lambda: calls.clear() or step(), retries=1)


if __name__ == "__main__":
    unittest.main()
