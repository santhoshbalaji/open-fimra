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

FIXTURES = Path(__file__).with_name("fixtures")


def shapefile(path, rows):
    with gdal.GetDriverByName("ESRI Shapefile").Create(str(path), 0, 0, 0, gdal.GDT_Unknown) as source:
        layer = source.CreateLayer(path.stem, spatial_ref(4326), ogr.wkbPolygon)
        layer.CreateField(ogr.FieldDefn("source_id", ogr.OFTString))
        for source_id, polygon in rows:
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField("source_id", source_id)
            feature.SetGeometry(ogr.CreateGeometryFromWkb(polygon.wkb))
            layer.CreateFeature(feature)


class AdminTest(unittest.TestCase):
    def test_load_assign_private_and_atomic(self):
        with tempfile.TemporaryDirectory() as directory:
            states = Path(directory) / "states.shp"
            districts = Path(directory) / "districts.shp"
            shapefile(states, [("s1", box(70, 10, 72, 11)), ("s2", box(72, 10, 73, 11))])
            shapefile(districts, [
                ("d1", box(70, 10, 71, 11)), ("d2", box(71, 10, 72, 11)), ("d3", box(72, 10, 73, 11)),
            ])
            with psycopg.connect(os.environ["FIMRA_REFERENCE_DATABASE_URL"]) as connection:
                try:
                    def import_build(version):
                        load(connection, version, states, districts, "source_id", "source_id",
                             FIXTURES / "admin-lgd.csv", FIXTURES / "admin-crosswalk.csv", None, None,
                             synthetic=True)

                    import_build("synthetic")
                    for lon, expected in (
                        (70.5, (9001, "Demo State", 9101, "Demo West")),
                        (71, (9001, "Demo State", 9101, "Demo West")),
                        (71.5, (9001, "Demo State", 9102, "Demo East")),
                        (72.5, (9002, "Other Demo State", 9201, "Other Demo District")),
                        (80, None),
                    ):
                        result = connection.execute(
                            "SELECT * FROM ref_admin.assign_point('synthetic', %s, 10.5)", (lon,),
                        ).fetchone()
                        self.assertEqual(result, expected)
                    self.assertIsNone(connection.execute(
                        "SELECT * FROM ref_admin.assign_point('unknown', 70.5, 10.5)"
                    ).fetchone())
                    scope, table, func = connection.execute("""
                        SELECT n.nspacl::text, c.relacl::text, p.proacl::text
                        FROM pg_namespace n
                        JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = 'units'
                        JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = 'assign_point'
                        WHERE n.nspname = 'ref_admin'
                    """).fetchone()
                    for acl in (scope, table, func):
                        self.assertNotRegex(acl, r"(^|[,{])=")
                    (Path(directory) / "districts.shp").unlink()
                    shapefile(districts, [("d1", box(70, 10, 71, 11))])
                    with self.assertRaisesRegex(ValueError, "missing district polygons"):
                        import_build("incomplete")
                    self.assertEqual(connection.execute(
                        "SELECT source_version FROM ref_admin.builds"
                    ).fetchall(), [("synthetic",)])
                finally:
                    connection.rollback()


if __name__ == "__main__":
    gdal.UseExceptions()
    ogr.UseExceptions()
    osr.UseExceptions()
    unittest.main()
