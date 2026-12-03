"""Exercise the private loader on synthetic Demo State polygons in an owned worktree DB."""
import os
from pathlib import Path
import tempfile
import unittest

import psycopg
from osgeo import gdal, ogr, osr
from shapely.geometry import box

from admin import load
from basemap import spatial_ref
from sources import fingerprint

FIXTURES = Path(__file__).with_name("fixtures")


def shapefile(path, rows, *, polygon_z=False):
    with gdal.GetDriverByName("ESRI Shapefile").Create(str(path), 0, 0, 0, gdal.GDT_Unknown) as source:
        layer = source.CreateLayer(path.stem, spatial_ref(4326), ogr.wkbPolygon25D if polygon_z else ogr.wkbPolygon)
        layer.CreateField(ogr.FieldDefn("source_id", ogr.OFTString))
        for source_id, polygon in rows:
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField("source_id", source_id)
            shape = ogr.CreateGeometryFromWkb(polygon.wkb)
            if polygon_z:
                shape.Set3D(True)
            feature.SetGeometry(shape)
            layer.CreateFeature(feature)


class AdminTest(unittest.TestCase):
    def test_load_assign_private_and_atomic(self):
        with tempfile.TemporaryDirectory() as directory:
            states = Path(directory) / "states.shp"
            districts = Path(directory) / "districts.shp"
            shapefile(states, [("0", box(70, 10, 72, 11)), ("1", box(72, 10, 74, 11)),
                               ("2", box(74, 10, 75, 11))])
            district_rows = [
                ("0", box(70, 10, 71, 11)), ("0", box(71, 10, 72, 11)), ("2", box(72, 10, 73, 11)),
                ("2", box(74, 10, 75, 11)), ("4", box(73, 10, 74, 11)),
            ]
            shapefile(districts, district_rows, polygon_z=True)
            exclusions = FIXTURES / "admin-excluded.csv"
            with (
                psycopg.connect(os.environ["FIMRA_REFERENCE_DATABASE_URL"]) as connection,
                connection.transaction(force_rollback=True),
            ):
                def import_build(version, excluded_path=exclusions, district_id="@fid"):
                    load(connection, version, states, districts, "@fid", district_id,
                         FIXTURES / "admin-lgd.csv", FIXTURES / "admin-crosswalk.csv", None, None,
                         excluded_path=excluded_path, synthetic=True)

                import_build("synthetic")
                manifest, = connection.execute("SELECT manifest FROM ref_admin.builds").fetchone()
                self.assertEqual(manifest["source_id_fields"], {"state": "@fid", "district": "@fid"})
                self.assertEqual(manifest["sources"]["excluded"], {
                    "file": exclusions.name, **fingerprint(exclusions),
                    "counts": {
                        "state": {"total": 1, "by_reason": {"disputed": 1}},
                        "district": {"total": 2, "by_reason": {"disputed": 1, "no_current_district": 1}},
                    },
                })
                for lon, expected in (
                    (70.5, (9001, "Demo State", 9101, "Demo West")),
                    (71, (9001, "Demo State", 9101, "Demo West")),
                    (71.5, (9001, "Demo State", 9102, "Demo East")),
                    (72.5, (9002, "Other Demo State", 9201, "Other Demo District")),
                    (73.5, (9002, "Other Demo State", None, None)),
                    (74.5, None),
                    (80, None),
                ):
                    result = connection.execute(
                        "SELECT * FROM ref_admin.assign_point('synthetic', %s, 10.5)", (lon,),
                    ).fetchone()
                    self.assertEqual(result, expected)
                self.assertIsNone(connection.execute(
                    "SELECT * FROM ref_admin.assign_point('unknown', 70.5, 10.5)"
                ).fetchone())
                self.assertEqual(connection.execute("""
                    SELECT ordinal, state_lgd_code, district_lgd_code FROM ref_admin.assign_point(
                        'synthetic', ARRAY[70.5, 73.5, 74.5]::double precision[],
                        ARRAY[10.5, 10.5, 10.5]::double precision[]
                    ) ORDER BY ordinal
                """).fetchall(), [(1, 9001, 9101), (2, 9002, None), (3, None, None)])
                scope, table, func = connection.execute("""
                    SELECT n.nspacl::text, c.relacl::text, p.proacl::text
                    FROM pg_namespace n
                    JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = 'units'
                    JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = 'assign_point'
                    WHERE n.nspname = 'ref_admin'
                """).fetchone()
                for acl in (scope, table, func):
                    self.assertNotRegex(acl, r"(^|[,{])=")
                self.assertEqual(connection.execute("""
                    SELECT count(*), max(ST_NDims(geom)) FROM ref_admin.units
                """).fetchone(), (5, 2))
                with self.assertRaisesRegex(ValueError, "Duplicate or unmapped district source ID"):
                    import_build("duplicate-attribute", district_id="source_id")
                with self.assertRaisesRegex(ValueError, "Duplicate or unmapped state source ID"):
                    import_build("no-exclusions", excluded_path=None)
                invalid = Path(directory) / "invalid.csv"
                for line in ("district,0,overlap", "district,3,duplicate", "district,4,"):
                    invalid.write_text(exclusions.read_text() + line + "\n")
                    with self.assertRaisesRegex(ValueError, "Exclusions require"):
                        import_build("invalid-exclusions", excluded_path=invalid)
                invalid.write_text(exclusions.read_text() + "district,5,missing\n")
                with self.assertRaisesRegex(ValueError, "missing district polygons"):
                    import_build("missing-exclusion", excluded_path=invalid)
                (Path(directory) / "districts.shp").unlink()
                shapefile(districts, district_rows[:-1], polygon_z=True)
                with self.assertRaisesRegex(ValueError, "missing district polygons"):
                    import_build("incomplete")
                self.assertEqual(connection.execute(
                    "SELECT source_version FROM ref_admin.builds"
                ).fetchall(), [("synthetic",)])



if __name__ == "__main__":
    gdal.UseExceptions()
    ogr.UseExceptions()
    osr.UseExceptions()
    unittest.main()
