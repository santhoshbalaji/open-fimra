"""Offline tests for the public hospital list, on made-up places."""
import csv
import json
from pathlib import Path
import tempfile
import unittest

from shapely import to_wkb
from shapely.geometry import box

import hospitals


def record(name, lon, lat, **changes):
    return {"name": name, "kind": "Community health centre", "place": "Demo Town", "district": "Demo District",
            "state": "Demo West", "lon": lon, "lat": lat, **changes}


class HospitalTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        with (self.root / "units.csv").open("w", newline="") as file:
            rows = csv.writer(file)
            rows.writerow(["level", "lgd_code", "name", "state", "source", "geometry"])
            for level, code, name, state, shape in [
                ("state", 97, "Demo West", 97, box(76, 20, 78, 22)), ("state", 98, "Lake Province", 98, box(78, 20, 80, 22)),
                ("district", 971, "Demo District", 97, box(76, 20, 77, 22)), ("district", 972, "Other Hills", 97, box(77, 20, 78, 22)),
                ("district", 981, "Far Plains", 98, box(78, 20, 80, 22)),
            ]:
                rows.writerow([level, code, name, state, "synthetic", to_wkb(shape, hex=True)])
        self.units = hospitals.read_units(self.root / "units.csv")

    def test_a_position_must_fit_its_record(self):
        good = [record(f"CHC Place {letter}", 76.1234 + i / 10, 20.5678) for i, letter in enumerate("ABCD")]
        rows, states, counts = hospitals.check([
            *good,
            record("CHC Near The Border", 77.0512, 21.1234),
            record("CHC Wrong District", 77.7123, 21.1234),
            record("CHC Wrong State", 78.6123, 21.1234),
            record("CHC New District", 77.6123, 21.6234, district="Named Later"),
            record("CHC Round", 76.5, 21.5),
            *[record(f"CHC Shared {i}", 76.3331, 21.3331) for i in range(3)],
            record("Demo Eye Hospital", 76.4567, 21.7654),
            record("CHC Lonely", 78.9123, 21.1234, state="Lake Province", district="Far Plains"),
        ], self.units)
        self.assertEqual(counts, {"kept": 7, "outside its district": 1, "outside its state": 1, "rounded position": 1,
                                  "position shared by many": 3, "special or not a hospital": 1})
        self.assertEqual({row["shown"] for row in rows}, {"Place A", "Place B", "Place C", "Place D", "Near The Border", "New District", "Lonely"})
        self.assertEqual(states, ["97"], "One hospital in a state is too few to say which is nearest")

    def test_the_larger_of_two_records_at_one_place_stays(self):
        rows, _, _ = hospitals.check([record("Demo CHC", 76.1234, 20.5678),
                                      record("Demo SDH", 76.1236, 20.5679, kind="Sub-district hospital")], self.units)
        self.assertEqual([row["kind"] for row in rows], ["Sub-district hospital"])

    def test_names_leave_out_the_kind(self):
        for name, shown in {
            "CHC MERTA": "Merta", "Khushalanagar CHC": "Khushalanagar", "KudachiCHC": "Kudachi", "(FRU) MUDIGERE TALUKA HOSPITAL": "Mudigere",
            "General Hospital Hisar": "Hisar", "Sub Div Hospital Hathua": "Hathua", "Barari R H": "Barari",
            "Civil Hospital": "Demo Town", "Tirot Sing Memorial Hospital": "Tirot Sing Memorial Hospital",
        }.items():
            self.assertEqual(hospitals.shown_name(name, "Demo Town", "Demo District"), shown)

    def test_a_release_never_changes(self):
        build, root = self.root / "demo-v1", self.root / "published"
        rows, _, _ = hospitals.check([record("CHC One", 76.1234, 20.5678), record("CHC Two", 76.9234, 19.9999)], self.units)
        hospitals.build(rows, ["97"], "2025", build)
        pointer = hospitals.publish(build, root)
        self.assertEqual(json.loads((root / "hospitals/latest.json").read_text()), pointer)
        self.assertEqual(pointer["tiles"], {"20-76": "v/hospitals-demo-v1/20-76.json"})
        tile = json.loads((root / pointer["tiles"]["20-76"]).read_text())
        self.assertEqual(tile["hospitals"], [["One", hospitals.NAMES.index("Community health centre"), 76.1234, 20.5678]])
        self.assertEqual(hospitals.publish(build, root), pointer)
        (build / "20-76.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "immutable"):
            hospitals.publish(build, root)


if __name__ == "__main__":
    unittest.main()
