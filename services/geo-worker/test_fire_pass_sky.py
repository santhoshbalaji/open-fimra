"""Synthetic NOAA cloud masks, validation controls, and a migrated evidence store."""

import io
import os
import unittest
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import h5py
import numpy as np
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from shapely import Point

from fire_event_products import coverage_metrics
from fire_event_state import event_status
from fire_events import apply_sky_evidence
from fire_pass_evidence import PRODUCTS, Delivery, PassEvidence, Receipt
from fire_pass_inventory import refresh_inventory, save_elements
from fire_pass_sky import (METHOD, collect_due, configured_method, lookup_requests, read_granule,
                           sample_requests, validate, validation_report)
from orbit_elements import parse_element
from publication_dossier import coverage
from publication_events import public_status
from test_fire_passes import GP, SITE, SYNTHETIC_GRANULE

FIRE_KEY = ("VIIRS_EFIRE_VIIRSI_EDR/2026/11/26/EFIRE-VIIRSI_v1r3_n20_"
            "s202611260800050_e202611260801250_c202611260823000.nc")
MASK_KEY = ("s3://noaa-nesdis-n20-pds/VIIRS-JRR-CloudMask/2026/11/26/JRR-CloudMask_v3r2_j01_"
            "s202611260800050_e202611260801250_c202611260823000.nc")
NOW = datetime(2026, 11, 26, 15, tzinfo=UTC)


def synthetic_mask():
    longitude, latitude = SITE
    lon, lat = np.meshgrid(longitude + np.arange(-3, 4) * .0075, latitude + np.arange(-2, 3) * .0075)
    mask = np.zeros(lat.shape, dtype="i1")
    mask[2, 4:6] = [3, 1]
    quality = np.zeros_like(mask)
    quality[1, 3] = 2
    buf = io.BytesIO()
    with h5py.File(buf, "w") as dataset:
        for name, data in (("Longitude", lon), ("Latitude", lat), ("CloudMask", mask), ("CloudMaskQualFlag", quality)):
            dataset.create_dataset(name, data=data, chunks=(2, 2), compression="gzip")
        dataset.create_dataset("Unused", data=np.zeros(512 << 10, dtype="u1"))
    buf.seek(0)
    return MASK_KEY, buf


class SkyEvidenceRulesTest(unittest.TestCase):
    def test_matches_point_and_falls_back_for_probable_bad_and_outside_pixels(self):
        lon, lat = SITE
        points = [SITE, (lon + .0075, lat), (lon + .015, lat), (lon, lat - .0075), (lon + .030, lat)]
        data = synthetic_mask()[1].getvalue()
        reads = []

        class Response(io.BytesIO):
            def __init__(self, body, content_range=None):
                super().__init__(body)
                self.status = 206 if content_range else 200
                self.headers = {"Content-Range": content_range}

        def request(arg, **_):
            if isinstance(arg, str):
                self.assertIn("JRR-CloudMask_v3r2_j01_s202611260800050_e202611260801250_c", arg)
                key = MASK_KEY.split("/", 3)[3]
                return Response(f"<ListBucketResult><Contents><Key>{key}</Key><Size>{len(data)}</Size>"
                                '<ETag>"synthetic"</ETag></Contents></ListBucketResult>'.encode())
            self.assertEqual(arg.get_header("If-match"), '"synthetic"')
            start, end = map(int, arg.get_header("Range").removeprefix("bytes=").split("-"))
            reads.append((start, end))
            return Response(data[start:end + 1], f"bytes {start}-{end}/{len(data)}")

        with patch("fire_pass_sky.urlopen", side_effect=request):
            key, samples = read_granule(FIRE_KEY, points)
        self.assertEqual(key, MASK_KEY)
        self.assertTrue(reads)
        self.assertLess(sum(end - start + 1 for start, end in reads), len(data))
        self.assertEqual([samples[p][1] if samples[p] else None for p in points],
                         ["clear", "cloudy", "unknown", "unknown", None])

    def test_overlapping_masks_disagree_and_missing_granule_retries(self):
        def read(key, locations):
            if key == "missing":
                return None, {}
            return key, {p: (0, key) for p in locations}

        rows = [{"longitude": SITE[0], "latitude": SITE[1], "fire_granules": keys}
                for keys in [("clear",), ("clear", "cloudy"), ("clear", "missing")]]
        self.assertEqual(list(sample_requests(rows, read)),
                         [("clear", "clear"), ("unknown", "clear"), (None, None)])

    def test_latest_pass_controls_status_and_counts_split_without_missing_delivery(self):
        start = NOW - timedelta(hours=5)
        p = PassEvidence("base", "NOAA-20", "VIIRS", start, start + timedelta(seconds=2), "fresh",
                         "observed_with_no_fire_detected", NOW, ())
        cloud = replace(p, pass_id="cloud", cloud="cloudy")
        clear = replace(p, pass_id="clear", cloud="clear")
        unknown = replace(p, pass_id="unknown")
        missed = replace(clear, pass_id="missed", status="data_not_received")
        passes = [clear, cloud, unknown, missed]
        output = coverage(coverage_metrics(passes, NOW))
        self.assertEqual(output["sky_counts"], {"clear": 1, "cloudy": 1, "unknown": 1})
        self.assertEqual(output["missed_or_not_delivered"], 1)
        self.assertIn("Not seen in 1 expected pass · cloud unknown", output["not_seen"])
        for latest, expected in ((clear, "notSeenClear.one"), (cloud, "notSeenCloudy.one"), (unknown, "notSeen.one"),
                                 (missed, "noData.one")):
            history = [replace(p, ends_at=p.ends_at + timedelta(seconds=3)) if p == latest else p for p in passes]
            status = public_status(event_status(history, set(), start - timedelta(minutes=1), NOW))
            self.assertEqual(status["key"], f"firePass.{expected}")
        old = coverage(coverage_metrics([unknown], NOW))
        self.assertNotIn("sky_counts", old)
        self.assertEqual(old["not_seen"], "Not seen in 1 expected pass · cloud unknown")

    def test_validation_requires_zero_cloudy_fire_pixels_and_adjacent_agreement(self):
        pairs = [({"sky": "clear", "pass_id": f"{i}-a"}, {"sky": "clear", "pass_id": f"{i}-b"})
                 for i in range(10)]
        # Include both kinds of proper agreement in the synthetic report.
        for a, b in pairs[-2:]:
            a["sky"] = b["sky"] = "cloudy"
        controls = [("clear", MASK_KEY)] * 30 + [(None, None)] * 9
        self.assertTrue(validation_report(controls, pairs)["passed"])
        self.assertFalse(validation_report(controls + [("cloudy", MASK_KEY)], pairs)["passed"])
        self.assertFalse(validation_report(controls, pairs[:-1])["passed"])
        for _, b in pairs[:4]:
            b["sky"] = "cloudy"
        self.assertFalse(validation_report(controls, pairs)["passed"])


@unittest.skipUnless(os.getenv("FIMRA_EVENT_LEDGER_TEST") == "1", "requires a migrated test database")
class SkyEvidenceStorageTest(unittest.TestCase):
    def test_collection_is_idempotent_and_lookup_requires_passed_method_and_receipt_cutoff(self):
        with psycopg.connect(os.environ["FIMRA_DATABASE_URL"], autocommit=True) as db:
            with db.transaction(force_rollback=True):
                self.check_storage(db)

    def check_storage(self, db):
        element = parse_element(GP)
        save_elements(db, [element], "celestrak-archive")
        start, end = SYNTHETIC_GRANULE
        refresh_inventory(db, start - timedelta(minutes=3), end + timedelta(minutes=3), [element.satellite])
        db.row_factory = dict_row
        pass_id = element.satellite.pass_id(46747)
        point = (pass_id, *SITE)
        requests = {point: (start, (FIRE_KEY,))}
        last_seen = start - timedelta(hours=2)
        due = end + timedelta(hours=4)
        receipt = Receipt("granule", FIRE_KEY, end + timedelta(minutes=20), False)
        delivery = Delivery(PRODUCTS["NOAA-20"][-1], due, "received_no_fire", receipt, receipt.received_at, (FIRE_KEY,))
        p = PassEvidence(pass_id, "NOAA-20", "VIIRS", start, end, "fresh",
                         "observed_with_no_fire_detected", due, (delivery,))
        groups, clusters = {"group": {"tier": "tracked"}}, {"group": [{"satellite": "NOAA-20", "link_at": last_seen}]}
        windows, passes = {"group": (last_seen, NOW, Point(*SITE))}, {"group": [p]}
        with patch.dict(os.environ, {"FIMRA_FIRE_SKY_COLLECT": "1", "FIMRA_FIRE_SKY_APPROVED_METHOD": ""}):
            self.assertIsNone(apply_sky_evidence(db, groups, clusters, windows, passes, NOW))
        self.assertEqual(passes["group"][0].cloud, "unknown")
        with patch("fire_pass_sky.mask_object", side_effect=lambda _: synthetic_mask()):
            self.assertEqual(collect_due(db), 1)
        lookup_requests(db, requests, NOW, collect=True, approved=None)
        self.assertEqual(collect_due(db), 0)
        self.assertEqual(lookup_requests(db, requests, NOW, collect=False, approved=METHOD), {})
        latest = db.execute("SELECT now() AS instant").fetchone()["instant"]
        samples = lookup_requests(db, requests, latest, collect=False, approved=METHOD)
        self.assertEqual(samples[point]["sky"], "clear")
        self.assertEqual(samples[point]["evidence_key"], MASK_KEY)
        self.assertEqual(lookup_requests(db, requests, latest, collect=False, approved=None), {})
        with patch.dict(os.environ, {"FIMRA_FIRE_SKY_APPROVED_METHOD": METHOD, "FIMRA_FIRE_SKY_COLLECT": "0"}):
            self.assertIsNone(configured_method(db))
            db.execute("INSERT INTO fire_pass_sky_validation (method_version, report) VALUES (%s, %s)",
                       (METHOD, Jsonb({"passed": True})))
            self.assertEqual(configured_method(db), METHOD)
            self.assertEqual(apply_sky_evidence(db, groups, clusters, windows, passes, latest), METHOD)
            self.assertEqual(passes["group"][0].cloud, "clear")
        with patch.dict(os.environ, {"FIMRA_FIRE_SKY_APPROVED_METHOD": ""}):
            self.assertIsNone(configured_method(db))
        self.assertFalse(validate(db, start, end, 30)["passed"])
