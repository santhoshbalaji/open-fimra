"""Synthetic footprint context sampling and persistence tests."""

from datetime import UTC, date, datetime, timedelta
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
from osgeo import gdal, osr
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
import shapely
from shapely.geometry import box

from context_raster import (
    CLASSES, CONTEXT_SCHEMA, FLAT, LAND_COVER, METRIC_CRS, TERRAIN, TERRAIN_NODATA,
    SETTLEMENT_CONTEXT_SCHEMA, SETTLEMENT_NODATA, SETTLEMENTS,
    ContextRasters, circular_mean, land_cover_context, settlement_band, spatial_reference, terrain_context,
)
from detection_context import FixedHeatCatalog, archive_batch, live_batch
from detection_enrichment import footprint_batch, watch_batches
from publication_event_inputs import event_season_start


def make_raster(path, data, step, *, x=0, y=200, terrain=False):
    bands, height, width = data.shape
    driver = gdal.GetDriverByName("GTiff" if path else "MEM")
    raster = driver.Create(str(path or ""), width, height, bands, gdal.GDT_Int16 if terrain else gdal.GDT_UInt16)
    raster.SetGeoTransform((x, step, 0, y, 0, -step))
    raster.SetSpatialRef(spatial_reference(METRIC_CRS))
    if terrain:
        for i in range(1, bands + 1):
            raster.GetRasterBand(i).SetNoDataValue(TERRAIN_NODATA)
    raster.WriteArray(data)
    return raster


def make_reference(root, version, elevation, *, settlements=False):
    path = root / "context" / version
    path.mkdir(parents=True)
    schema = SETTLEMENT_CONTEXT_SCHEMA if settlements else CONTEXT_SCHEMA
    (path / "manifest.json").write_text(json.dumps({"version": version, "schema_version": schema}))
    projection = osr.CoordinateTransformation(spatial_reference(4326), spatial_reference(METRIC_CRS))
    x, y, _ = projection.TransformPoint(80, 20)
    values = np.empty((3, 25, 25), dtype=np.int16)
    values[0], values[1], values[2] = elevation, 0, FLAT
    make_raster(path / TERRAIN, values, 90, x=x - 1000, y=y + 1000, terrain=True).Close()
    cover = np.zeros((len(CLASSES), 25, 25), dtype=np.uint16)
    cover[0] = 10_000
    make_raster(path / LAND_COVER, cover, 100, x=x - 1000, y=y + 1000).Close()
    if settlements:
        with gdal.GetDriverByName("GTiff").Create(str(path / SETTLEMENTS), 30, 30, 1, gdal.GDT_Byte) as mask:
            mask.SetGeoTransform((x - 1500, 100, 0, y + 1500, 0, -100))
            mask.SetSpatialRef(spatial_reference(METRIC_CRS))
            mask.GetRasterBand(1).SetNoDataValue(SETTLEMENT_NODATA)
            mask.GetRasterBand(1).WriteArray(np.ones((30, 30), dtype=np.uint8))


class ContextSamplingTests(unittest.TestCase):
    def setUp(self):
        gdal.UseExceptions()

    def test_void_flat_and_circular_mean(self):
        with make_raster(None, np.array([[[100, 200, 300, TERRAIN_NODATA]],
                                        [[150, 300, 0, TERRAIN_NODATA]],
                                        [[3590, 10, FLAT, TERRAIN_NODATA]]]), 100, terrain=True) as raster:
            summary = terrain_context(raster, box(0, 100, 400, 200))
            self.assertEqual(summary, {
                "elevation_min_m": 100, "elevation_mean_m": 200, "elevation_max_m": 300,
                "slope_mean_deg": 1.5, "slope_max_deg": 3.0, "aspect_deg": 0.0, "flat": False,
                "elevation_coverage": .75, "slope_coverage": .75,
            })
            self.assertTrue(terrain_context(raster, box(200, 100, 300, 200))["flat"])
            self.assertIsNone(terrain_context(raster, box(300, 100, 400, 200))["flat"])
        self.assertIsNone(circular_mean(np.array([90, 270]), np.ones(2)))

    def test_partial_raster_edges_and_class_share_sums(self):
        values = np.zeros((len(CLASSES), 1, 2), dtype=np.uint16)
        values[0, 0, 0], values[1, 0, 0], values[-1, 0, 1] = 5000, 2500, 10_000
        partial = box(-50, 100, 150, 200)
        with make_raster(None, values, 100) as raster:
            shares = land_cover_context(raster, partial)
            self.assertEqual(set(shares), set(map(str, CLASSES)) | {"unmapped"})
            self.assertAlmostEqual(sum(shares.values()), 1)
            self.assertEqual({k: v for k, v in shares.items() if v},
                             {"10": .25, "20": .125, "100": .25, "unmapped": .375})
            self.assertEqual(land_cover_context(raster, box(-150, 100, -50, 200))["unmapped"], 1)
        with make_raster(None, np.array([[[100, 200]], [[150, 300]], [[900, 900]]]),
                         100, terrain=True) as raster:
            summary = terrain_context(raster, partial)
        self.assertAlmostEqual(summary["elevation_coverage"], .75)
        self.assertAlmostEqual(summary["elevation_mean_m"], 400 / 3)

    def test_explicit_version_never_follows_current(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "current").write_text("unrelated-tree-reference\n")
            make_reference(root, "fixture-v1", 10)
            make_reference(root, "fixture-v2", 20, settlements=True)
            (root / "context" / "current").symlink_to("fixture-v2")
            with ContextRasters(root, "fixture-v1") as opened:
                footprint = opened.project(shapely.to_wkb(box(80, 20, 80.001, 20.001)))
                self.assertEqual(opened.sample(footprint)["elevation_mean_m"], 10)
                self.assertNotIn("settlement_band", opened.sample(footprint))
            with ContextRasters(root, "fixture-v2") as opened:
                self.assertEqual(opened.sample(footprint)["settlement_band"], 0)
            with self.assertRaisesRegex(ValueError, "immutable reference version"):
                ContextRasters(root, "current")
            (root / "context" / "fixture-v2" / "manifest.json").write_text('{"version":"fixture-v1"}')
            with self.assertRaisesRegex(ValueError, "Unexpected footprint context reference"):
                ContextRasters(root, "fixture-v2")

    def test_settlement_bands_use_cell_and_footprint_edges(self):
        with gdal.GetDriverByName("MEM").Create("", 420, 220, 1, gdal.GDT_Byte) as mask:
            mask.SetGeoTransform((-21000, 100, 0, 11000, 0, -100))
            band = mask.GetRasterBand(1)
            band.WriteArray(np.array([[1]], dtype=np.uint8), 210, 110)
            for gap, expected in ((0, 0), (999, 0), (1000, 1), (2000, 2), (5000, 3), (10000, 4)):
                footprint = box(100 + gap, -80, 600 + gap, -20)
                self.assertEqual(settlement_band(mask, footprint, 1, rectangle=True), expected)
                self.assertEqual(settlement_band(mask, footprint, 1), expected)
            # A diagonal bound can be within a kilometre while the polygon is farther away.
            footprint = shapely.Polygon([(100, 1700), (1800, 1700), (1800, -50)])
            self.assertEqual(settlement_band(mask, footprint, 1), 1)
            self.assertIsNone(settlement_band(mask, box(20800, -80, 21000, -20), 1, rectangle=True))
            band.WriteArray(np.array([[SETTLEMENT_NODATA]], dtype=np.uint8), 211, 110)
            self.assertEqual(settlement_band(mask, box(200, -80, 300, -20), 1, rectangle=True), 0)
            band.WriteArray(np.array([[SETTLEMENT_NODATA]], dtype=np.uint8), 230, 110)
            self.assertIsNone(settlement_band(mask, box(2000, -80, 2100, -20), 1, rectangle=True))

    def test_live_work_drains_without_idle_wait_after_a_slow_batch(self):
        args = SimpleNamespace(reference_dir="fixture", batch_size=100, admin_version=None,
                               context_version="fixture-v1", context_rate=250)
        connection = Mock()
        connection.execute.return_value.fetchone.return_value = {"acquired": True}
        clock = Mock()
        clock.monotonic.side_effect = [0, 0, 1, 1, 1]
        batch = Mock(side_effect=[100, StopIteration])
        with patch.multiple(
            "detection_enrichment",
            time=clock, reference_build=Mock(return_value="fixture"), open_reference=Mock(return_value=("tree", Mock())),
            bootstrap_batch=Mock(return_value=False), footprint_batch=Mock(return_value=0),
            admin_available=Mock(return_value=False), active_threshold=Mock(), share_batch=Mock(return_value=0),
            live_batch=batch,
        ), self.assertRaises(StopIteration):
            watch_batches(connection, args, object())
        self.assertEqual(batch.call_count, 2)
        clock.sleep.assert_not_called()


@unittest.skipUnless(os.environ.get("FIMRA_ENRICHMENT_TEST") == "1", "requires a migrated worktree database")
class ContextIntegrationTests(unittest.TestCase):
    def test_backfill_versions_retry_and_live_queue(self):
        gdal.UseExceptions()
        when = date(2081, 1, 1)
        with (tempfile.TemporaryDirectory() as directory,
              psycopg.connect(autocommit=True, row_factory=dict_row, options="-c TimeZone=UTC") as conn,
              conn.transaction(force_rollback=True)):
            root = Path(directory)
            for version, elevation in (("fixture-v1", 10), ("fixture-v2", 20)):
                make_reference(root, version, elevation, settlements=version == "fixture-v2")
            conn.execute("SELECT ensure_detection_partition(%s)", (when,))
            ids = []
            for source, product, instrument in (
                ("firms", "VIIRS_NOAA20_SP", "VIIRS"),
                ("firms", "MODIS_SP", "MODIS"),
                ("cdse", "SLSTR_FRP", "SLSTR"),
                ("synthetic", "SEVIRI_FRP", "SEVIRI"),
                ("firms", "VIIRS_NOAA20_SP", "VIIRS"),
            ):
                ids.append(conn.execute("""
                    INSERT INTO detections (source, product, instrument, source_key, satellite, observed_at, geom,
                                            scan_m, track_m)
                    VALUES (%s, %s, %s, %s, 'synthetic', %s, ST_SetSRID(ST_Point(80, 20), 4326), 386, 360)
                    RETURNING id
                """, (source, product, instrument, f"synthetic:context-{len(ids)}", when)).fetchone()["id"])
            # The late footprint gets its detection ID before the historical scan starts.
            conn.execute("DELETE FROM detection_enrichment WHERE detection_id = %s", (ids[-1],))
            while footprint_batch(conn, 100):
                pass
            conn.execute("DELETE FROM detection_footprint_context_pending")
            conn.execute("""
                INSERT INTO fixed_heat_sites
                    (grid_x, grid_y, geom, reference_version, share_method_version, detector_version, evidence, review_status)
                SELECT cell[1] + offset_x, cell[2], geom, 'tree', 'method', 'fixed-heat-v1', '{}', status
                FROM (SELECT geom, fixed_heat_cell(geom) AS cell FROM detections WHERE id = %s) d
                CROSS JOIN (VALUES (0, 'pending'), (2, 'confirmed')) reviews(offset_x, status)
            """, (ids[0],))
            catalog = FixedHeatCatalog(conn)

            for version in ("fixture-v1", "fixture-v2"):
                with ContextRasters(root, version) as rasters:
                    start = (ids[0] - 1, when)
                    cursor, scanned, changes = archive_batch(conn, rasters, version, catalog, start, 2)
                    self.assertEqual((scanned, changes), (2, 2))
                    _, scanned, changes = archive_batch(conn, rasters, version, catalog, cursor, 2)
                    self.assertEqual((scanned, changes), (2, 1))
                    _, scanned, changes = archive_batch(conn, rasters, version, catalog, start, 10)
                    self.assertEqual((scanned, changes), (4, 0))

            rows = conn.execute("""
                SELECT detection_id, reference_version, elevation_mean_m, fixed_heat_distance_m,
                       fixed_heat_detector_version, fixed_heat_catalog_sha256, settlement_band
                FROM detection_footprint_context ORDER BY detection_id, reference_version
            """).fetchall()
            self.assertEqual([(r["detection_id"], r["elevation_mean_m"]) for r in rows],
                             [(key, v) for key in ids[:3] for v in (10, 20)])
            self.assertTrue(all(r["fixed_heat_distance_m"] > 0 for r in rows))
            self.assertTrue(all(r["fixed_heat_detector_version"] == "fixed-heat-v1" for r in rows))
            self.assertTrue(all(r["fixed_heat_catalog_sha256"] == catalog.digest for r in rows))
            self.assertEqual([r["settlement_band"] for r in rows], [None, 0] * 3)

            conn.execute("UPDATE fixed_heat_sites SET review_status = 'confirmed'")
            refreshed = FixedHeatCatalog(conn)
            self.assertNotEqual(catalog.digest, refreshed.digest)
            with ContextRasters(root, "fixture-v1") as rasters:
                _, scanned, changes = archive_batch(conn, rasters, "fixture-v1", refreshed, (ids[0] - 1, when), 10,
                                                    refresh_fixed_heat=True)
                self.assertEqual((scanned, changes), (4, 3))
                self.assertEqual(conn.execute("""
                    SELECT count(*) AS count FROM detection_footprint_context
                    WHERE fixed_heat_distance_m = 0 AND reference_version = 'fixture-v1'
                """).fetchone()["count"], 3)
                conn.execute("INSERT INTO detection_enrichment (detection_id, observed_at) VALUES (%s, %s)", (ids[-1], when))
                self.assertEqual(footprint_batch(conn, 100), 1)
                self.assertEqual(live_batch(conn, rasters, "fixture-v1"), 1)
                self.assertEqual(live_batch(conn, rasters, "fixture-v1"), 0)
                self.assertEqual(conn.execute("""
                    SELECT fixed_heat_distance_m FROM detection_footprint_context
                    WHERE detection_id = %s AND reference_version = 'fixture-v1'
                """, (ids[-1],)).fetchone()["fixed_heat_distance_m"], 0)

            season = event_season_start(datetime(when.year, when.month, when.day, tzinfo=UTC), "season-large")
            old = season - timedelta(seconds=1)
            for letter, key, tier, seen in zip("ABC", ids, ("large", "tracked", "tracked"), (old, season, old)):
                event_id = "IN-2081-" + letter * 26
                conn.execute("""
                    INSERT INTO fire_events (event_id, parameter_version, allocation_key, current_revision)
                    VALUES (%s, 'calibration-v1', repeat('a', 64), 1)
                """, (event_id,))
                conn.execute("""
                    INSERT INTO fire_event_revisions (event_id, revision, summary, changed_fields, reason, input_watermark)
                    VALUES (%s, 1, %s, ARRAY['fixture'], 'initial', '{}')
                """, (event_id, Jsonb({"tier": tier, "last_seen": seen.isoformat()})))
                conn.execute("""
                    INSERT INTO fire_event_members VALUES ('calibration-v1', %s, %s, %s, %s, %s)
                """, (key, when, key, when, event_id))
            with ContextRasters(root, "fixture-v2") as rasters:
                _, scanned, changes = archive_batch(conn, rasters, "scoped-fixture", refreshed,
                                                    (ids[0] - 1, when), 10, season_start=season)
                self.assertEqual((scanned, changes), (5, 2))
                scoped = conn.execute("""
                    SELECT detection_id FROM detection_footprint_context
                    WHERE reference_version = 'scoped-fixture' ORDER BY detection_id
                """).fetchall()
                self.assertEqual([row["detection_id"] for row in scoped], ids[:2])
