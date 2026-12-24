"""Synthetic source, clipping, freshness and public outlook checks."""

import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import h5py
import numpy as np
from osgeo import gdal, osr
from psycopg.sql import Identifier, SQL
from shapely import box

from admin_assignment import assign_admin_day
from fire_weather_outlook import (
    CACHE_FILE, CPC_ID, GWIS_ID, MAX_AGE, Grid, Run, cpc_catalogue, fetch_latest, read_cpc, read_gwis_tiff, source_for,
)
from official_alerts import touched_districts
from publication_outlook import CPC_RIGHTS, INDEX, classify, outlook_at, summarize
from publish_fire_map import publish, read_json
from test_publish_fire_map import database, database_role, synthetic_admin_version, threshold

ORIGIN = datetime(2026, 2, 5, tzinfo=UTC)
RETRIEVED = ORIGIN + timedelta(hours=29)
MODEL = Run(ORIGIN, "synthetic")
VALID = tuple(ORIGIN + timedelta(days=i) for i in range(1, 4))
ISSUED = ORIGIN + timedelta(hours=28)


def netcdf_fixture(path):
    with h5py.File(path, "w") as file:
        file.attrs.update(cycle_date=ORIGIN.date().isoformat(), cycle_hour="00Z",
                          model="GEFS Ensemble Mean", creation_date=ISSUED.isoformat())
        for name, points, units in (
            ("time", np.arange(16), f"days since {VALID[0]:%Y-%m-%d} 00:00:00"),
            ("latitude", [18.0, 18.5, 19.0], None),
            ("longitude", [75.0, 75.5, 76.0], None),
        ):
            axis = file.create_dataset(name, data=points)
            if units:
                axis.attrs["units"] = units
            axis.make_scale(name)
        file["time"].attrs["calendar"] = "proleptic_gregorian"
        file.create_dataset("lead_day", data=np.arange(1, 17))
        values = np.broadcast_to(np.arange(9, dtype=np.float32).reshape(3, 3), (16, 3, 3)).copy()
        values[:, 2, 0] = -9999
        values[:, 1, 1] = np.nan
        values[:, 1, 2] = np.inf
        band = file.create_dataset("fwi", data=values, compression="gzip", chunks=(8, 3, 3))
        band.attrs["units"] = "1"
        band.attrs["_FillValue"] = [-9999.0]
        for dimension, name in zip(band.dims, ("time", "latitude", "longitude")):
            dimension.attach_scale(file[name])


def synthetic_source():
    source = Mock(id=CPC_ID)
    source.latest.return_value = MODEL
    source.read.return_value = Grid(
        74.75, 19.25, .5,
        np.array([[[4., np.nan], [12., 40.]], [[23., 25.], [np.nan, 40.]], [[40., 60.], [72., 9.]]]),
        VALID, ISSUED,
    )
    return source


class OutlookTests(unittest.TestCase):
    def test_cpc_catalogue_contract(self):
        stamp = ORIGIN.date().isoformat()
        filename = f"gefs_fwi_{ORIGIN:%Y%m%d}_00z_ensmean.nc"
        catalogue = {"datasets": {stamp: {"netcdf": {"cycle": "00Z", "path": filename}},
                                  (ORIGIN + timedelta(days=1)).date().isoformat(): {}}}
        self.assertEqual(cpc_catalogue(catalogue, ORIGIN).model_run, ORIGIN)
        self.assertTrue(cpc_catalogue(catalogue, ORIGIN).locator.endswith(filename))
        self.assertIsNone(cpc_catalogue(catalogue, ORIGIN - timedelta(days=1)))
        catalogue["datasets"][stamp]["netcdf"]["path"] = "../outside.nc"
        with self.assertRaisesRegex(ValueError, "catalogue"):
            cpc_catalogue(catalogue, ORIGIN)

    def test_cpc_dimensions_dates_units_and_missing_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "synthetic.nc"
            netcdf_fixture(path)
            bounds = (74.9, 17.9, 76.1, 19.1)
            grid = read_cpc(path, ORIGIN, bounds)
            self.assertEqual((grid.west, grid.north, grid.step, grid.issued, grid.valid),
                             (74.75, 19.25, .5, ISSUED, VALID))
            expected = [[np.nan, 7, 8], [3, np.nan, np.nan], [0, 1, 2]]
            np.testing.assert_array_equal(grid.values, [expected] * 3)
            for name, index, value, message in (
                ("lead_day", 15, 15, "valid dates"),
                ("time", 0, 1, "forecast days"),
                ("latitude", 1, 18.1, "grid spacing"),
            ):
                with self.subTest(dataset=name), h5py.File(path, "r+") as ds:
                    old = ds[name][index]
                    ds[name][index] = value
                    ds.flush()
                    with self.assertRaisesRegex(ValueError, message):
                        read_cpc(path, ORIGIN, bounds)
                    ds[name][index] = old
            with h5py.File(path, "r+") as ds:
                ds["fwi"].attrs["units"] = "K"
            with self.assertRaisesRegex(ValueError, "FWI field"):
                read_cpc(path, ORIGIN, bounds)

    def test_gwis_numeric_tiff_parser_and_inactive_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "synthetic.tif")
            with gdal.GetDriverByName("GTiff").Create(path, 2, 2, 1, gdal.GDT_Float32) as ds:
                spatial = osr.SpatialReference()
                spatial.ImportFromEPSG(4326)
                ds.SetSpatialRef(spatial)
                ds.SetGeoTransform((75, .1, 0, 19, 0, -.1))
                band = ds.GetRasterBand(1)
                band.SetNoDataValue(-9999)
                band.WriteArray(np.array([[0, -9999], [20, -1]], dtype=np.float32))
                band = None
            west, north, step, grid = read_gwis_tiff(path)
            self.assertEqual((west, north, step), (75, 19, .1))
            np.testing.assert_array_equal(grid, [[0, np.nan], [20, np.nan]])
            with gdal.Open(path, gdal.GA_Update) as ds:
                ds.SetGeoTransform((75, .1, .01, 19, 0, -.1))
            with self.assertRaisesRegex(ValueError, "transform"):
                read_gwis_tiff(path)
        with self.assertRaisesRegex(ValueError, "model run metadata"):
            source_for("gwis")

    def test_clipped_cache_retrieval_and_unchanged_stale_or_missing_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            source = synthetic_source()
            mask = box(74.9, 18.4, 75.1, 19.1)
            self.assertEqual(outlook_at(cache, CPC_ID, RETRIEVED)[0]["reason"], "missing")
            self.assertEqual(fetch_latest(source, cache, mask, lambda: RETRIEVED), "stored")
            status, record = outlook_at(cache, CPC_ID, RETRIEVED)
            self.assertEqual(status["status"], "available")
            self.assertEqual(outlook_at(cache, GWIS_ID, RETRIEVED)[0]["reason"], "source_inactive")
            self.assertEqual(record["values"], [[4, None, 12, None], [23, None, None, None], [40, None, 72, None]])
            self.assertEqual(status["issued_at"], ISSUED.isoformat().replace("+00:00", "Z"))
            self.assertEqual(status["retrieved_at"], RETRIEVED.isoformat().replace("+00:00", "Z"))
            path = cache / CACHE_FILE
            before = path.stat().st_mtime_ns
            self.assertEqual(fetch_latest(source, cache, mask, lambda: RETRIEVED + timedelta(hours=1)), "unchanged")
            self.assertEqual(path.stat().st_mtime_ns, before)
            stale = ORIGIN + MAX_AGE
            self.assertEqual(fetch_latest(source, cache, mask, lambda: stale), "stale")
            self.assertEqual(outlook_at(cache, CPC_ID, stale)[0]["reason"], "stale")
            source.latest.return_value = None
            self.assertEqual(fetch_latest(source, cache, mask, lambda: stale), "missing")
            self.assertTrue(path.is_file())
            source.read.assert_called_once()

    def test_classes_and_area_weights(self):
        values = np.array([0, 11.199, 11.2, 21.3, 38, 50, 70, 70.001], dtype=np.float32)
        np.testing.assert_array_equal(classify(values), [0, 0, 1, 2, 3, 4, 4, 5])
        summary = summarize(np.array([4., 30., np.nan]), np.array([1., 3., 2.]), 8)
        self.assertEqual(summary, {"mean_fwi": 23.5, "covered_share": .5, "class_shares": [.25, 0, .75, 0, 0, 0]})
        self.assertIsNone(summarize(np.array([np.nan]), np.array([1.]), 1)["mean_fwi"])


@unittest.skipUnless(os.getenv("FIMRA_PUBLISHER_TEST") == "publisher-test", "requires the dedicated publisher database")
class OutlookPublisherTest(unittest.TestCase):
    def test_available_unchanged_stale_and_disabled_outlook(self):
        with tempfile.TemporaryDirectory() as tmp, database() as db:
            root = Path(tmp) / "published"
            cache = Path(tmp) / "cache"
            cache.mkdir()
            mask = box(74.75, 18.25, 75.75, 19.25)
            self.assertEqual(fetch_latest(synthetic_source(), cache, mask, lambda: RETRIEVED), "stored")
            suffix = uuid4().hex
            admin_version = f"synthetic-outlook-{suffix}"
            threshold(db, admin_version)
            db.execute(Path("/admin.sql").read_text())
            synthetic_admin_version(db, admin_version, "Demo Outlook District")
            while assign_admin_day(db, admin_version) is not None:
                pass
            role = f"test_outlook_publisher_{suffix}"
            enrichment = f"test_outlook_enrichment_{suffix}"
            for name in (role, enrichment):
                db.execute(SQL("CREATE ROLE {}").format(Identifier(name)))
            try:
                grants = Path("/admin-runtime-grants.sql").read_text()
                grants = grants.replace("fimra_public_publisher", role).replace("fimra_public_enrichment", enrichment)
                db.execute(grants)
                grants = Path("/outlook-publisher-grants.sql").read_text()
                db.execute(grants.replace("fimra_public_publisher", role))
                with database_role(db, role):
                    self.check_publication(db, root, cache, mask, admin_version)
                    square = lambda lon, lat: [[lon, lat], [lon + 1, lat], [lon + 1, lat + 1], [lon, lat + 1], [lon, lat]]  # noqa: E731
                    self.assertEqual(
                        touched_districts(db, admin_version, {"in": [square(75, 15), square(84, 15)], "out": [square(84, 15)]}),
                        {"in": {"9101"}, "out": set()})
                    self.assertEqual(touched_districts(db, None, {"in": [square(75, 15)]}), {})
            finally:
                for name in (role, enrichment):
                    db.execute(SQL("DROP OWNED BY {}").format(Identifier(name)))
                    db.execute(SQL("DROP ROLE {}").format(Identifier(name)))

    def check_publication(self, db, root, cache, mask, admin_version):
        options = {"admin_source_version": admin_version, "day_count": 1, "month_count": 1}

        def cycle(at, **extra):
            version = publish(db, root, at, mask, "synthetic", **options, **extra)
            pointer = read_json(root / "latest.json")
            return version, pointer, read_json(root / pointer["manifest"])["files"]

        _, off, _ = cycle(RETRIEVED)
        self.assertNotIn("outlook", off)
        _, missing, _ = cycle(RETRIEVED, outlook_cache=cache.parent / "missing")
        self.assertEqual(read_json(root / missing["outlook"])["reason"], "missing")
        first, pointer, files = cycle(RETRIEVED, outlook_cache=cache)
        index = read_json(root / pointer["outlook"])
        self.assertEqual(files[INDEX]["path"], pointer["outlook"])
        self.assertEqual(index["status"], "available")
        self.assertEqual(index["grid_degrees"], .5)
        self.assertEqual(index["attribution"]["credit"], CPC_RIGHTS["credit"])
        self.assertIn(CPC_RIGHTS, read_json(root / pointer["rights"])["upstream"])
        self.assertEqual(len(index["days"]), 3)
        for day in index["days"]:
            with gdal.OpenEx(str(root / day["tiles"]), gdal.OF_VECTOR) as tiles:
                layer = tiles.GetLayerByName("fwi")
                self.assertIsNotNone(layer)
                self.assertGreaterEqual(layer.GetLayerDefn().GetFieldIndex("fwi"), 0)

        district_file = "areas/district/9101/outlook.json"
        area_index = read_json(root / pointer["areas"])
        shard = read_json(root / area_index["file_indexes"]["district-91"])
        district = read_json(root / shard[district_file])
        self.assertEqual(district["lgd_code"], "9101")
        self.assertEqual(district["name"], "Demo Outlook District")
        self.assertEqual(district["days"][0]["covered_share"], .7504)
        self.assertAlmostEqual(district["days"][0]["mean_fwi"], 18.7, places=1)
        self.assertEqual(set(district), {"name", "lgd_code", "model_run_at", "attribution", "days"})
        names = [name for name in files if name.startswith("outlook/") or name.endswith("/outlook.json")]
        print("Outlook fixture bytes", {name: files[name]["bytes"] for name in names}, flush=True)
        self.assertEqual(cycle(RETRIEVED, outlook_cache=cache)[0], first)
        with patch("publication_outlook.write_tiles", side_effect=AssertionError("unexpected rebuild")):
            _, _, repeated = cycle(RETRIEVED + timedelta(minutes=5), outlook_cache=cache)
        self.assertEqual({name: files[name] for name in names}, {name: repeated[name] for name in names})

        _, stale, stale_files = cycle(ORIGIN + MAX_AGE, outlook_cache=cache)
        self.assertEqual(read_json(root / stale["outlook"])["reason"], "stale")
        self.assertNotIn(district_file, stale_files)
        self.assertNotIn(CPC_RIGHTS, read_json(root / stale["rights"])["upstream"])
        _, disabled, _ = cycle(ORIGIN + MAX_AGE)
        self.assertNotIn("outlook", disabled)
