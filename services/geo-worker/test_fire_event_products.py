"""Synthetic metric footprints and delivery evidence for event products."""

import math
import unittest
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from shapely import MultiPolygon, box
from shapely.affinity import translate

from fire_event_products import Outline, coverage_metrics, frp_metrics, outlines, progression
from fire_event_state import subsequent_passes
from fire_events import preload_passes, progression_gap
from fire_pass_evidence import PassEvidence
from tracking_geometry import PROJECTION, geographic_union

AFTERNOON = datetime(2023, 5, 2, 8, tzinfo=UTC)
X, Y = PROJECTION.transform(80, 22)
FOOTPRINT = box(X, Y, X + 1000, Y + 1000)


def observed(day, east_m=0, north_m=0, *, hours=0, daytime=True, key=None):
    shape = geographic_union(translate(FOOTPRINT, east_m, north_m))
    return Outline(key or str(day), AFTERNOON + timedelta(days=day, hours=hours), "NOAA-20", 8,
                   ("axis-aligned-measured",), shape, daytime, 400, False)


def estimate(passes, *, gap=lambda *_: False, tier="large"):
    ordered = sorted(passes, key=lambda row: row.observed_at)
    return progression(tier, ordered, gap)


class FireEventProductRulesTest(unittest.TestCase):
    def test_eastward_new_area_has_true_bearing_and_qualified_rate(self):
        # The night pass contributes to the cumulative footprint. It leaves
        # only 800 metres of the next afternoon's kilometre-wide strip new.
        history = [
            observed(0), observed(1, 200, hours=-12, daytime=False, key="night"),
            observed(1, 1000), observed(1, 1000, hours=1, key="second-afternoon"), observed(2, 2000),
        ]
        result = estimate(history)
        self.assertIsNone(result["reason"])
        self.assertEqual([step["to_pass_key"] for step in result["steps"]], ["1", "2"])
        first, second = result["steps"]
        self.assertAlmostEqual(first["new_area_m2"], 800_000, delta=5)
        self.assertAlmostEqual(second["new_area_m2"], 1_000_000, delta=5)
        for step in result["steps"]:
            self.assertEqual(step["sector"], "E")
            start, end = step["bearing_start_deg"], step["bearing_end_deg"]
            self.assertLessEqual((90 - start) % 360, (end - start) % 360)
            expected_rate = step["new_area_m2"] / 1_000_000
            self.assertLess(step["apparent_rate_min_km_per_day"], expected_rate)
            self.assertGreater(step["apparent_rate_max_km_per_day"], expected_rate)

    def test_north_range_wraps_at_true_north(self):
        result = estimate([observed(day, north_m=day * 1000) for day in range(3)])
        self.assertIsNone(result["reason"])
        for step in result["steps"]:
            self.assertEqual(step["sector"], "N")
            self.assertGreater(step["bearing_start_deg"], step["bearing_end_deg"])

    def test_progression_suppression(self):
        baseline = [observed(day, day * 1000) for day in range(3)]
        cases = [
            ("not_large", baseline, {"tier": "tracked"}),
            ("too_few_passes", baseline[:2], {}),
            ("too_small_new_area", [baseline[0], observed(1, 500), baseline[2]], {}),
            ("scan_edge_pixels", [baseline[0], replace(baseline[1], scan_edge=True), baseline[2]], {}),
            ("scan_geometry_unknown", [replace(baseline[0], pixel_m=None), *baseline[1:]], {}),
            ("expected_pass_gap", [*baseline[:2], observed(3, 2000)], {}),
            ("expected_pass_gap", baseline, {"gap": lambda *_: True}),
            ("conflicting_directions", [*baseline[:2], observed(2, -1000)], {}),
            ("displacement_below_pixel", [replace(baseline[0], pixel_m=600), observed(1, 580), baseline[2]], {}),
        ]
        for reason, passes, kwargs in cases:
            with self.subTest(reason=reason):
                self.assertEqual(estimate(passes, **kwargs), {"reason": reason, "steps": []})

    def test_outline_unions_components_and_keeps_holes(self):
        outer = FOOTPRINT.difference(FOOTPRINT.buffer(-100))
        extra = translate(FOOTPRINT, 2500)
        clusters = [
            {"pass_key": "p", "shape": geographic_union(shape), "link_at": AFTERNOON,
             "satellite": "NOAA-20", "footprint_methods": (method,)}
            for shape, method in ((outer, "measured"), (extra, "nominal"))
        ]
        members = [{"pass_key": "p", "scan_m": 750, "track_m": 500, "day_night": "D"}]
        (outline,) = outlines(clusters, members)
        self.assertIsInstance(outline.shape, MultiPolygon)
        self.assertEqual(len(outline.shape.geoms), 2)
        self.assertEqual(sum(len(poly.interiors) for poly in outline.shape.geoms), 1)
        self.assertEqual(outline.footprint_methods, ("measured", "nominal"))
        self.assertTrue(outline.scan_edge)

    def test_frp_keeps_distinct_pixels_and_deduplicates_retrievals(self):
        def pixel(instrument, key, power, *, product="VIIRS_NOAA20_NRT", source="firms", day=0):
            return {"instrument": instrument, "satellite": "fixture", "source": source, "product": product,
                    "source_key": key, "pass_key": f"pass-{day}", "frp_mw": power,
                    "observed_at": AFTERNOON + timedelta(days=day)}

        viirs = [
            pixel("VIIRS", "pixel-a", 5), pixel("VIIRS", "pixel-a", 5),
            pixel("VIIRS", "pixel-b", 5), pixel("VIIRS", "pixel-c", 9),
            pixel("VIIRS", "pixel-d", None), pixel("VIIRS", "pixel-e", 0),
            pixel("VIIRS", "pixel-f", math.nan, day=1),
        ]
        other_series = [
            pixel("VIIRS", "pixel-a", 31, product="VIIRS_NOAA20_SP"),
            pixel("MODIS", "pixel-a", 32, product="MODIS_NRT"),
            pixel("SLSTR", "missing", None, product="SLSTR_S3A_FRP", source="cdse"),
        ]
        by_product = {row["product"]: row for row in frp_metrics([*viirs, *other_series])}
        nrt = by_product["VIIRS_NOAA20_NRT"]
        self.assertEqual((nrt["max_mw"], nrt["median_mw"], nrt["valid_count"], nrt["missing_count"]), (9, 5, 3, 3))
        self.assertEqual([row["sum_mw"] for row in nrt["passes"]], [19, None])
        self.assertEqual(by_product["VIIRS_NOAA20_SP"]["passes"][0]["sum_mw"], 31)
        self.assertEqual(by_product["MODIS_NRT"]["passes"][0]["sum_mw"], 32)
        self.assertIsNone(by_product["SLSTR_S3A_FRP"]["passes"][0]["sum_mw"])
        self.assertIsNone(by_product["SLSTR_S3A_FRP"]["median_mw"])

    def test_coverage_counts_delivery_and_absence_independently(self):
        start = AFTERNOON + timedelta(hours=6)
        end, due = start + timedelta(minutes=2), start + timedelta(hours=4)
        delivered = PassEvidence("delivered", "NOAA-20", "VIIRS", start, end, "fresh",
                                 "observed_with_fire", due, ())
        passes = [delivered, replace(delivered, pass_id="missed", status="data_not_received"),
                  replace(delivered, pass_id="delivered-empty", status="observed_with_no_fire_detected"),
                  replace(delivered, pass_id="accepted-event-pass"), replace(delivered, pass_id="stale", confidence="stale"),
                  replace(delivered, pass_id="pending", due_at=due + timedelta(days=1))]
        counts = coverage_metrics(subsequent_passes(passes, {"accepted-event-pass"}, AFTERNOON, due), due)
        self.assertEqual(counts["delivered_no_detection"], 2)
        self.assertEqual(counts["missed_or_not_delivered"], 1)
        self.assertEqual(counts["cloud"], "unknown")
        self.assertEqual(counts["not_seen"]["text"], "Not seen in 2 expected passes · cloud unknown")
        self.assertEqual(counts["no_data"]["text"], "No data received for 1 pass")
        self.assertEqual(counts["not_seen_passes"],
                         [[(start + timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%MZ"), "NOAA-20"]] * 2)

    def test_expected_gap_requires_due_local_afternoon_delivery(self):
        earlier, later = observed(0), observed(1, 1000)
        start = earlier.observed_at + timedelta(hours=1)
        end, due = start + timedelta(minutes=2), start + timedelta(hours=4)
        missed = PassEvidence("missed", "NOAA-20", "VIIRS", start, end, "fresh", "data_not_received", due, ())
        as_of = later.observed_at + timedelta(days=1)
        self.assertTrue(progression_gap([missed], [], earlier, later, as_of))
        seen = {"satellite": "NOAA-20", "link_at": start}
        self.assertFalse(progression_gap([missed], [seen], earlier, later, as_of))
        self.assertTrue(progression_gap([missed], [{**seen, "satellite": "NOAA-21"}], earlier, later, as_of))
        other_passes = [
            replace(missed, status="observed_with_no_fire_detected"),
            replace(missed, confidence="stale"),
            replace(missed, due_at=as_of + timedelta(hours=1)),
            replace(missed, starts_at=start + timedelta(hours=12), ends_at=end + timedelta(hours=12)),
        ]
        self.assertFalse(progression_gap(other_passes, [], earlier, later, as_of))

    def test_progression_and_status_preload_share_a_batch(self):
        first, second = observed(0), observed(1)
        third = replace(observed(2), satellite="NOAA-21")
        begin, end = third.observed_at, third.observed_at + timedelta(days=7)
        point = third.shape.representative_point()
        status = {"g": (begin, end, point)}
        gaps = [("g", first.pass_key, second.pass_key), ("g", second.pass_key, third.pass_key)]
        rows = [{"satellite": s} for s in ("NOAA-20", "NOAA-21", "Suomi NPP")]
        with (patch("fire_events.point_inventory", return_value=dict.fromkeys(["g", *gaps], rows)),
              patch("fire_events.expected_passes_batch") as lookup):
            preload_passes(None, status, end, {"g": [first, second, third]})
        lookup.assert_called_once()
        self.assertEqual(lookup.call_args.args[1], {
            **status,
            gaps[0]: (first.observed_at, second.observed_at, first.shape.representative_point()),
            gaps[1]: (second.observed_at, third.observed_at, second.shape.representative_point()),
        })
        self.assertEqual(lookup.call_args.kwargs["inventory"], {"g": rows, gaps[0]: rows[:1], gaps[1]: rows[:2]})


if __name__ == "__main__":
    unittest.main()
