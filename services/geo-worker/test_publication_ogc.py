"""Exercise the static GIS publication, including GDAL's OAPIF driver."""

import json
import shutil
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

import pyarrow as pa
import pyarrow.parquet as pq

from publication_files import read_json, write_json
from publication_formats import POINTS
from publication_ogc import (
    EVENT_CAP, GEOJSON, OPENAPI, PAGE_SIZE, POINT_CAP, event_bucket, point_buckets, promote_ogc, write_ogc,
)
from publication_rights import CC_BY, rights

NOW = datetime(2025, 2, 2, 12, tzinfo=UTC)


def prepare_points(root, count):
    start = NOW - timedelta(hours=1)
    rows = [{
        "hotspot_id": str(index + 1), "observed_at": start + timedelta(seconds=index),
        "longitude": float(index % 10), "latitude": 0.0,
        "source": "firms", "tree_cover_share": 0.75, "state": "Synthetic Area", "state_lgd_code": "999",
    } for index in range(count)]
    path = root / ".publisher" / "day"
    path.mkdir(exist_ok=True)
    pq.write_table(pa.Table.from_pylist(rows, schema=POINTS), path / "points.geoparquet")
    return {NOW.date().isoformat(): path}


def publish_fixture(root, base, version, count, cutoff=NOW):
    stage = root / "v" / version
    stage.mkdir(parents=True)
    (root / ".publisher").mkdir(exist_ok=True)
    register = rights(set(), "synthetic")
    write_json(stage / "rights.json", register)
    bundles = write_ogc(stage, root, base, cutoff, prepare_points(root, count), register,
                        f"v/{version}/rights.json", None, cutoff, "season-large")
    promote_ogc(root, version, True)
    return bundles


class OGCUnitTests(unittest.TestCase):
    def test_rolling_windows_and_complete_utc_days(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tick = timedelta(seconds=1)
            week, yesterday = NOW - timedelta(days=7), NOW - timedelta(days=1)
            stamps = (week, week + tick, yesterday, yesterday + tick, NOW, NOW + tick)
            days = {}
            for pair in range(0, len(stamps), 2):
                day = stamps[pair].date().isoformat()
                folder = root / day
                folder.mkdir()
                points = [{"hotspot_id": str(index), "observed_at": stamps[index], "latitude": 0, "longitude": 0}
                          for index in range(pair, pair + 2)]
                pq.write_table(pa.Table.from_pylist(points, schema=POINTS), folder / "points.geoparquet")
                days[day] = folder
            buckets = {bucket[0]: [item["id"] for item in bucket[-1]] for bucket in point_buckets(days, NOW)}
            self.assertEqual(buckets["hotspots-24h"], ["4", "3"])
            self.assertEqual(buckets["hotspots-7d"], ["4", "3", "2", "1"])
            self.assertEqual(buckets["hotspots-2025-02-01"], ["3", "2"])
            self.assertNotIn("hotspots-2025-02-02", buckets)

    def test_documents_feature_caps_and_immutable_navigation(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            base = "https://gis.example.test/published/ogc"
            first = publish_fixture(root, base, "one", POINT_CAP + 1)
            ogc = root / "ogc"
            landing = read_json(ogc / "index.json")
            links = {link["rel"]: link for link in landing["links"]}
            self.assertEqual(links["self"]["href"], base)
            self.assertEqual(links["service-desc"]["type"], OPENAPI)
            self.assertEqual(links["data"]["href"], base + "/collections")
            self.assertEqual(read_json(ogc / "conformance.json")["conformsTo"], [])
            api = read_json(ogc / "api.json")
            items = api["paths"]["/collections/{collectionId}/items"]["get"]
            self.assertEqual([p["name"] for p in items["parameters"]], ["collectionId"])
            self.assertIn(GEOJSON, items["responses"]["200"]["content"])
            collections = read_json(ogc / "collections.json")["collections"]
            self.assertEqual(len(collections), 9)
            collection = read_json(ogc / "collections/hotspots-24h.json")
            self.assertEqual(collection, collections[0])
            self.assertEqual(collection["featureCap"], POINT_CAP)
            self.assertTrue(collection["truncated"])
            alternate = next(link for link in collection["links"] if link["rel"] == "alternate")
            self.assertEqual(alternate["href"], base + "/collections/hotspots-24h.json")
            self.assertIn(CC_BY, {link["href"] for link in collection["links"]})
            self.assertIn("firms", {source["id"] for source in collection["sources"]})
            self.assertEqual(read_json(ogc / "collections/hotspots-2025-02-01/items.geojson")["features"], [])

            def follow(url):
                return read_json(root / urlsplit(url).path.removeprefix("/published/"))

            page = read_json(ogc / "collections/hotspots-24h/items.geojson")
            initial_page = page
            initial_uri = page["links"][0]["href"]
            ids, last = [], None
            while True:
                links = {link["rel"]: link["href"] for link in page["links"]}
                self.assertEqual(follow(links["self"]), page)
                self.assertEqual(links.get("prev"), last)
                self.assertEqual(page["numberReturned"], PAGE_SIZE)
                self.assertEqual(page["numberMatched"], POINT_CAP)
                self.assertTrue(page["truncated"])
                ids.extend(item["id"] for item in page["features"])
                if "next" not in links:
                    break
                page, last = follow(links["next"]), links["self"]
            self.assertEqual(ids, list(map(str, range(POINT_CAP + 1, 1, -1))))
            single = read_json(ogc / f"collections/hotspots-24h/items/{ids[0]}.geojson")
            self.assertEqual(single["id"], ids[0])
            self.assertEqual(single["properties"]["state_lgd_code"], "999")
            self.assertEqual(single["links"][0]["href"], f"{base}/collections/hotspots-24h/items/{ids[0]}")
            self.assertFalse((ogc / "collections/hotspots-24h/items/1.geojson").exists())

            objects = set(root.glob("o/*/*"))
            second = publish_fixture(root, base, "two", POINT_CAP + 1, NOW + timedelta(minutes=5))
            self.assertEqual(first, second)
            self.assertEqual(objects, set(root.glob("o/*/*")))

            third = publish_fixture(root, base, "three", POINT_CAP + 2, NOW + timedelta(minutes=5))
            self.assertEqual(first[2:], third[2:])
            self.assertNotEqual(first[:2], third[:2])
            new_objects = set(root.glob("o/*/*")) - objects
            self.assertEqual(len(new_objects), 2)
            self.assertEqual(follow(initial_uri), initial_page)
            new_pages = [path for bundle in third[:2] for path in (root / "v" / bundle).glob("*.geojson")]
            metadata = list((root / "v/three/ogc").rglob("*.json"))
            print(f"OGC fixture: 0 new bundles and 0 new item objects on idle cycle, "
                  f"{len(new_pages)} new pages and {len(new_objects)} item objects "
                  f"({sum(p.stat().st_size for p in [*new_pages, *new_objects])} bytes) "
                  f"after one added point, {len(metadata)} live metadata files "
                  f"({sum(p.stat().st_size for p in metadata)} bytes)", flush=True)
            promote_ogc(root, "three", False)
            self.assertFalse(ogc.exists())
            self.assertTrue((root / "v" / first[0] / "items.geojson").is_file())

    def test_events_use_public_locations_and_page_scope(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / ".publisher").mkdir()
            entries = {}
            for index in range(EVENT_CAP + 3):
                item_id = f"fixture-{index:04}"
                key = f"key-{index}"
                summary = root / "v" / key / "events" / item_id / "summary.json"
                summary.parent.mkdir(parents=True)
                seen = "2024-09-01T02:00:00Z" if index < 2 else "2025-02-02T02:00:00Z"
                write_json(summary, {"first_seen": seen, "last_seen": seen, "viirs_count": 2,
                                     "tier": "large" if index == 1 else "tracked",
                                     "private_fixture_field": "omit"})
                entries[item_id] = [index, key, [1.0, 2.0]]
            refs = root / "v/catalogue/events/.refs.json"
            refs.parent.mkdir(parents=True)
            write_json(refs, {"current": entries, "aliases": {"synthetic-merged": [1, "fixture-0000"]}})
            _, _, _, _, cap, selected = event_bucket(root, "catalogue", NOW, "season-large")
            self.assertEqual(cap, EVENT_CAP)
            self.assertEqual(len(selected), EVENT_CAP + 1)
            self.assertNotIn("fixture-0000", {item["id"] for item in selected})
            self.assertEqual(selected[0]["geometry"]["coordinates"], [1.0, 2.0])
            self.assertNotIn("private_fixture_field", selected[0]["properties"])
            write_json(refs, {"current": {k: entries[k] for k in ("fixture-0000", "fixture-0001")}})
            scoped = event_bucket(root, "catalogue", NOW, "season-large")[-1]
            self.assertEqual([item["id"] for item in scoped], ["fixture-0001"])


class FixtureHTTP(SimpleHTTPRequestHandler):
    """Serve fixture documents with the public origin's extension mapping."""

    extensions_map = {".json": "application/json", ".geojson": GEOJSON}

    def translate_path(self, path):
        path = urlsplit(path).path.rstrip("/")
        if path == "/published/ogc":
            path += "/index.json"
        elif path.startswith("/published/ogc/") and not Path(path).suffix:
            path += ".geojson" if "/items" in path else ".json"
        return super().translate_path(path)

    def guess_type(self, path):
        return OPENAPI if path.endswith("/ogc/api.json") else super().guess_type(path)

    def log_request(self, code="-", size="-"):
        self.server.requests.append((self.path, int(code)))


@unittest.skipUnless(shutil.which("ogrinfo"), "ogrinfo is available in the pinned GDAL worker image")
class OGRFixtureTests(unittest.TestCase):
    def test_ogr_discovers_layers_reads_all_pages_and_filters_locally(self):
        with tempfile.TemporaryDirectory() as temp:
            with ThreadingHTTPServer(("127.0.0.1", 0), lambda *args: FixtureHTTP(*args, directory=temp)) as http:
                http.requests = []
                base = f"http://127.0.0.1:{http.server_port}/published/ogc"
                publish_fixture(Path(temp) / "published", base, "one", PAGE_SIZE * 2 + 5)
                thread = Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    def ogr(*args):
                        result = subprocess.run(["ogrinfo", "-ro", "-json", f"OAPIF:{base}", *args],
                                                capture_output=True, text=True, timeout=30)
                        self.assertEqual(result.returncode, 0, result.stderr)
                        return json.loads(result.stdout)["layers"]

                    layers = ogr("-al", "-so")
                    self.assertEqual(len(layers), 9)
                    layer = ogr("-features", "hotspots-24h")[0]
                    self.assertEqual(layer["featureCount"], PAGE_SIZE * 2 + 5)
                    self.assertEqual(len(layer["features"]), PAGE_SIZE * 2 + 5)
                    filtered = ogr("-features", "-spat", "-0.5", "-0.5", "0.5", "0.5", "hotspots-24h")[0]
                    self.assertEqual(len(filtered["features"]), (PAGE_SIZE * 2 + 14) // 10)
                    self.assertTrue(any("limit=" in path for path, _ in http.requests))
                    self.assertTrue(any("bbox=" in path for path, _ in http.requests))
                    self.assertTrue(any("/page-3.geojson" in path for path, _ in http.requests))
                    self.assertTrue(all(status == 200 for _, status in http.requests), http.requests)

                finally:
                    http.shutdown()
                    thread.join()
