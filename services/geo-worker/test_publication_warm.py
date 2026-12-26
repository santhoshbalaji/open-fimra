"""Cache warming against a small local server that can be slow, hang or fail."""

import json
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from publication_warm import AT_ONCE, first_files, site_origin, warm

SITE = "https://site.example"
POINTER = {
    "areas": "o/areas.json", "fire_groups": "o/groups.json", "state_directory": "o/states.json",
    "official_alerts": "o/alerts.json", "official_alert_areas": "o/alert-areas.json", "points_24h": "o/points.geojson",
    "freshness": "o/freshness.json", "weather_forecast": "o/forecast.json", "hotspot_events": "o/events.json",
    "manifest": "v/new/manifest.json", "briefs": "o/briefs.json", "events": {"directory": "o/directory.json", "listing": None},
}


class WarmTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "o").mkdir()
        names = [name for name in POINTER.values() if isinstance(name, str) and name.startswith("o/")]
        for name in [*names, "o/india.json", "o/directory.json"]:
            (self.root / name).write_text("{}")
        (self.root / "o/areas.json").write_text(json.dumps({"india": "areas/india.json", "objects": {"areas/india.json": "o/india.json"}}))
        self.seen, self.origins, self.open, self.most = [], set(), 0, 0
        self.release, self.lock = threading.Event(), threading.Lock()
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                with test.lock:
                    test.seen.append(self.path)
                    test.origins.add(self.headers["Origin"])
                    test.open += 1
                    test.most = max(test.most, test.open)
                try:
                    test.answer(self)
                except OSError:
                    pass
                finally:
                    with test.lock:
                        test.open -= 1

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.server.block_on_close = False
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.release.set)

    def answer(self, request, status=200):
        time.sleep(.02)
        request.send_response(status)
        request.end_headers()
        request.wfile.write(b"{}")

    def run_warm(self, limit=5, base=None):
        started = time.monotonic()
        with patch("builtins.print") as output:
            warm(base or f"http://127.0.0.1:{self.server.server_port}/published/", SITE, self.root, POINTER, limit)
        return output.call_args.args[0], time.monotonic() - started

    def test_asks_for_the_first_files_as_the_site_does(self):
        line, _ = self.run_warm()
        self.assertEqual(line, "Fire Map cache warming: 12 of 12 ready")
        self.assertIn("/published/o/areas.json", self.seen[:AT_ONCE])
        self.assertEqual(len(self.seen), len(set(self.seen)))
        self.assertNotIn("/published/latest.json", self.seen)
        self.assertEqual(self.origins, {SITE})
        self.assertLessEqual(self.most, AT_ONCE)

    def test_leaves_out_missing_and_very_large_files(self):
        with (self.root / "o/points.geojson").open("wb") as file:
            file.truncate((4 << 20) + 1)
        (self.root / "o/alerts.json").unlink()
        names = first_files(self.root, POINTER)
        self.assertEqual(names[:4], ["o/areas.json", "o/groups.json", "o/states.json", "o/india.json"])
        self.assertEqual(names[-1], "o/briefs.json", "A file for another page comes last")
        self.assertTrue({"o/points.geojson", "o/alerts.json"}.isdisjoint(names))

    def test_a_server_that_hangs_costs_only_the_limit(self):
        self.answer = lambda request: self.release.wait(20)
        line, seconds = self.run_warm(limit=.5)
        self.assertEqual(line, "Fire Map cache warming: 0 of 12 ready")
        self.assertLess(seconds, 1.5)
        self.assertLessEqual(len(self.seen), AT_ONCE)

    def test_a_server_that_sends_a_little_at_a_time_costs_only_the_limit(self):
        def answer(request):
            request.send_response(200)
            request.end_headers()
            while not self.release.wait(.05):
                request.wfile.write(b" ")
        self.answer = answer
        _, seconds = self.run_warm(limit=.5)
        self.assertLess(seconds, 1.5)

    def test_a_failure_writes_one_line(self):
        self.answer = lambda request: WarmTests.answer(self, request, 503)
        self.assertEqual(self.run_warm()[0], "Fire Map cache warming: 0 of 12 ready")
        for base in ("ftp://data.example/", "https://user:secret@data.example/"):
            self.assertEqual(self.run_warm(base=base)[0], "Fire Map cache warming skipped (ValueError)")
        (self.root / "o/areas.json").unlink()
        self.assertEqual(self.run_warm()[0], "Fire Map cache warming skipped (FileNotFoundError)")

    def test_the_site_is_the_first_named_origin(self):
        self.assertEqual(site_origin(" https://a.example, https://b.example"), "https://a.example")
        for origins in ("*", "", None):
            self.assertIsNone(site_origin(origins))


if __name__ == "__main__":
    unittest.main()
