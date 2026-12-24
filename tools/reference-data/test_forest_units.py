"""Offline tests for the private forest file, on made-up places."""
from pathlib import Path
import tempfile
import unittest

from osgeo import ogr
import pyarrow as pa
import pyarrow.parquet as parquet
from shapely import to_wkb
from shapely.geometry import box

import forest_units


class ForestUnitTests(unittest.TestCase):
    def test_names_are_one_style_without_the_kind(self):
        for value, shown in {" ": None, "NA": None, None: None, "DEMO_SOUTH": "Demo South", "Hills Forest Division": "Hills",
                             "Lake Beat": "Lake", "McDemo": "McDemo", "Range": "Range"}.items():
            self.assertEqual(forest_units.clean(value), shown)

    def test_one_file_holds_both_layers(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name, column in (("beats", str.title), ("recorded", str.lower)):
                parquet.write_table(pa.table({
                    column("beat_name"): ["DEMO", " "], column("range"): ["Lake Range", " "], column("division"): ["Hills", " "],
                    column("name_of_rf"): [" ", "Demo Forest"],
                    "geometry": [to_wkb(box(78, 22, 79, 23)), to_wkb(box(79, 22, 80, 23))],
                }), root / f"{name}.parquet")
            counts = forest_units.build(root / "beats.parquet", root / "recorded.parquet", root / "units.fgb")
            self.assertEqual(counts, {"beats": 2, "recorded": 2})
            data = ogr.Open(str(root / "units.fgb"))
            layer = data.GetLayer(0)
            layer.SetSpatialFilterRect(78.4, 22.4, 78.6, 22.6)
            self.assertEqual({(row["beat"], row["range"], row["division"], row["forest"], row["recorded"]) for row in layer},
                             {("Demo", "Lake", "Hills", None, 0), ("Demo", "Lake", "Hills", None, 1)})
            with self.assertRaisesRegex(ValueError, "exists"):
                forest_units.build(root / "beats.parquet", root / "recorded.parquet", root / "units.fgb")


if __name__ == "__main__":
    unittest.main()
