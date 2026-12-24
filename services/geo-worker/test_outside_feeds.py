import io
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from email.message import Message
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

import numpy as np
import shapely

import official_alerts
import outside_feeds
import weather_forecast
from gfs_weather import HOUR, SHAPE, Asset
from gfs_weather import Message as GribMessage
from publication_rights import rights

NOW = datetime(2026, 12, 23, 14, 0, tzinfo=UTC)
PLACES = {
    "country/india": {"name": "India"},
    "state/901": {"name": "Demo State", "lgd_code": "901"},
    "state/902": {"name": "Hill & Valley", "lgd_code": "902"},
    "district/9001": {"name": "Demo District", "lgd_code": "9001", "state_lgd_code": "901"},
}


def outline(*squares):
    """Write shapes like SACHET: latitude first, one degree wide."""
    corners = lambda lat, lon: ((lat, lon), (lat, lon + 1), (lat + 1, lon + 1), (lat + 1, lon), (lat, lon))  # noqa: E731
    return ("<alert>" + "".join(f"<polygon>{' '.join(f'{a},{b}' for a, b in corners(*square))}</polygon>"
                                for square in squares) + "</alert>").encode()


def cap(event="Pre Fire Alert", headline="Agency has issued an alert on likelihood of forest fire till 30th December.&amp;nbsp; Keep vigilant.",
        area="Demo State", expires="2026-12-30T16:43:00+05:30", kind="Alert", references="", status="Actual", extra=""):
    return f"""<?xml version="1.0"?><cap:alert xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">
      <cap:identifier>IN-1</cap:identifier><cap:sender>Agency</cap:sender><cap:sent>2026-12-23T16:41:30+05:30</cap:sent>
      <cap:status>{status}</cap:status><cap:msgType>{kind}</cap:msgType><cap:scope>Public</cap:scope>
      <cap:references>{references}</cap:references>
      <cap:info><cap:language>en-IN</cap:language><cap:event>{event}</cap:event>
        <cap:effective>2026-12-23T16:43:00+05:30</cap:effective><cap:expires>{expires}</cap:expires>
        <cap:headline>{headline}</cap:headline><cap:instruction></cap:instruction>
        <cap:area><cap:areaDesc>{area}</cap:areaDesc>{extra}</cap:area></cap:info></cap:alert>""".encode()


def listing(*items):
    return ("<html><dl>" + "".join(
        f'<dd><a href="{official_alerts.SITE}/FetchXMLFile?identifier={identifier}">{headline}</a></dd><dt>Wed</dt>'
        for identifier, headline in items) + "</dl></html>").encode()


class Response(io.BytesIO):
    def __init__(self, body, etag=None):
        super().__init__(body)
        self.headers = Message()
        if etag:
            self.headers["ETag"] = etag


class Site:
    """Answer like SACHET, with an ETag on each message."""

    def __init__(self, items, messages, shapes=b"<alert></alert>"):
        self.listing, self.messages, self.shapes, self.requests = listing(*items), messages, shapes, []

    def __call__(self, request, timeout):
        etag = request.get_header("If-none-match")
        self.requests.append((request.full_url.rsplit("/", 1)[1], etag))
        if request.full_url == official_alerts.LISTING:
            return Response(self.listing)
        if "FetchPolygonXMLFile" in request.full_url:
            return Response(self.shapes)
        body = self.messages[request.full_url.rsplit("=", 1)[1]]
        if isinstance(body, Exception):
            raise body
        if etag == '"1"':
            raise HTTPError(request.full_url, 304, "Not Modified", Message(), None)
        return Response(body, '"1"')


class OfficialAlertTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)

    def refresh(self, site, now=NOW):
        record = official_alerts.refresh(self.cache, now, site)
        outside_feeds.store(self.cache, official_alerts.CACHE_FILE, record)
        return official_alerts.current_alerts(self.cache, now, PLACES)[0]["items"]

    def test_only_fire_messages_are_read_and_quoted(self):
        site = Site([("100000001", "Heavy rain is likely"), ("100000002", "Likelihood of forest fire")], {"100000002": cap()})
        alert, = self.refresh(site)
        self.assertEqual([name for name, _ in site.requests], [
            "rss_india.xml", "FetchXMLFile?identifier=100000002", "FetchPolygonXMLFile?identifier=100000002"])
        self.assertEqual((alert["sender"], alert["states"], alert["expires"]), ("Agency", ["901"], "2026-12-30T11:13:00Z"))
        self.assertEqual(alert["headline"],
                         "Agency has issued an alert on likelihood of forest fire till 30th December. Keep vigilant.")
        self.assertTrue(alert["url"].endswith("identifier=100000002"))

    def test_kept_alerts_are_not_shown_when_the_feed_is_silent_for_a_day(self):
        self.refresh(Site([("100000002", "forest fire")], {"100000002": cap()}))
        self.assertTrue(official_alerts.current_alerts(self.cache, NOW + timedelta(hours=24), PLACES)[0]["items"])
        self.assertEqual(official_alerts.current_alerts(self.cache, NOW + timedelta(hours=25), PLACES), (None, None))

    def test_a_kept_message_is_checked_with_its_etag_and_leaves_when_it_expires(self):
        site = Site([("100000002", "forest fire")], {"100000002": cap()})
        first = self.refresh(site)
        gone = Site([("100000001", "Heavy rain")], site.messages)
        self.assertEqual(self.refresh(gone), first)
        self.assertEqual(gone.requests[1], ("FetchXMLFile?identifier=100000002", '"1"'))
        self.assertEqual(self.refresh(gone, NOW + timedelta(days=8)), [])

    def test_a_newer_message_replaces_or_cancels_an_older_one(self):
        old = ("100000002", "forest fire")
        update = cap(kind="Update", references="IN-100000002", area="8 districts of Hill and Valley")
        items = self.refresh(Site([("100000003", "forest fire"), old], {"100000002": cap(), "100000003": update}))
        self.assertEqual([(item["id"], item["states"]) for item in items], [("100000003", ["902"])])
        cancel = cap(kind="Cancel", references="Agency,IN-100000003,2026-12-23T16:41:30+05:30")
        self.assertEqual(self.refresh(Site([("100000004", "forest fire"), old], {
            "100000002": cap(), "100000003": update, "100000004": cancel})), [])

    def test_an_update_with_the_same_identifier_stays(self):
        update = cap(kind="Update", references="FSI,IN-100000002_103,2026-12-23T16:41:30+05:30")
        self.assertEqual([item["id"] for item in self.refresh(Site([("100000002", "forest fire")], {"100000002": update}))],
                         ["100000002"])

    def test_shapes_are_kept_as_sent_and_name_the_districts(self):
        site = Site([("100000002", "forest fire")], {"100000002": cap()}, outline((20, 78), (21, 78)))
        self.refresh(site)
        touched = lambda areas: {key: {"9001", "9002", "404"} for key in areas}  # noqa: E731
        places = {**PLACES, "district/9002": {"name": "Next District", "lgd_code": "9002", "state_lgd_code": "902"}}
        alerts, areas = official_alerts.current_alerts(self.cache, NOW, places, touched)
        alert, = alerts["items"]
        self.assertEqual((alert["states"], alert["districts"], alert["shapes"]), (["901"], ["9001"], 2),
                         "A district outside the named state is left out")
        shape, = areas["features"]
        self.assertEqual((shape["properties"], shape["geometry"]["type"]), ({"id": "100000002"}, "MultiPolygon"))
        self.assertEqual(shape["geometry"]["coordinates"][1], [[[78, 21], [79, 21], [79, 22], [78, 22], [78, 21]]])
        before = len(site.requests)
        self.refresh(site)
        self.assertEqual(len(site.requests), before + 2, "Shapes are read once for each message")
        with patch.object(official_alerts, "MAX_CORNERS", 9):
            alerts, areas = official_alerts.current_alerts(self.cache, NOW, places, touched)
        self.assertEqual((areas["features"], alerts["items"][0]["shapes"], alerts["items"][0]["states"]), ([], 0, ["901"]))

    def test_an_alert_stays_when_its_shapes_are_broken_and_they_are_read_later(self):
        site = Site([("100000002", "forest fire")], {"100000002": cap()})
        for broken in (b"<html>", outline((50, 78)), b"<alert><polygon>20,78 21,78</polygon></alert>",
                       b"<alert><polygon>north</polygon></alert>"):
            site.shapes = broken
            self.assertEqual([item["shapes"] for item in self.refresh(site)], [0])
        site.shapes = outline((20, 78))
        self.assertEqual([item["shapes"] for item in self.refresh(site)], [1])

    def test_districts_come_from_government_codes(self):
        code = ("<cap:geocode><cap:valueName>LGD District Code</cap:valueName><cap:value>{}</cap:value></cap:geocode>")
        alert, = self.refresh(Site([("100000002", "forest fire")], {
            "100000002": cap(area="2 districts", extra=code.format(9001) + code.format(4))}))
        self.assertEqual((alert["districts"], alert["states"]), (["9001"], ["901"]))

    def test_other_and_broken_messages_do_not_hide_a_good_one(self):
        items = self.refresh(Site([(str(100000000 + n), "forest fire") for n in range(5)], {
            "100000000": b"<html>", "100000001": cap(status="Exercise"), "100000002": cap(),
            "100000003": HTTPError("url", 500, "error", Message(), None), "100000004": cap(expires="")}))
        self.assertEqual([item["id"] for item in items], ["100000002"])

    def test_an_rss_listing_reads_the_title_before_the_link(self):
        rss = ("<rss><channel><item><title>Heavy rain</title><link>x/FetchXMLFile?identifier=100000001</link></item>"
               "<item><title>Forest fire likely</title><link>x/FetchXMLFile?identifier=100000002</link></item></channel></rss>")
        self.assertEqual(official_alerts.fire_items(rss.encode()), ["100000002"])

    def test_rights_name_each_outside_source_once(self):
        register = rights(set(), event_sources={"noaa_gfs"}, outside={
            "official_alerts": official_alerts.SACHET_SOURCE, "weather_forecast": weather_forecast.GFS_SOURCE})
        self.assertEqual([item["id"] for item in register["upstream"]].count("noaa_gfs"), 1)
        self.assertEqual(register["datasets"]["official_alerts"], ["ndma_sachet"])


class Model:
    """A small GFS: hot afternoons, wind from the west, and 1 mm of rain in each period."""

    def __init__(self, newest):
        self.newest = newest

    def index(self, cycle, lead):
        if cycle > self.newest or cycle == self.newest and lead > 78:
            return None
        fields = [("temperature", None), ("rh", None), ("u", None), ("v", None), ("gust", None), ("rain", lead - 6), ("rain", 0)]
        return Asset(cycle, lead, cycle, "", "", 1, tuple(GribMessage(name, 0, 1, start) for name, start in fields))

    def grid(self, asset, message):
        hour = asset.valid_at.hour
        value = {"temperature": 30 + hour / 3, "rh": 60 - hour, "u": hour, "v": 0, "gust": 20,
                 "rain": 1 if message.start_hour == asset.lead - 6 else 99}[message.field]
        return np.full(SHAPE, value, dtype="<f4")


class WeatherForecastTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)

    def test_days_follow_the_indian_calendar(self):
        midnight = datetime(2026, 12, 23, tzinfo=UTC)
        self.assertEqual([(str(day), leads, ends) for day, leads, ends in weather_forecast.plan(midnight)][:2], [
            ("2026-12-23", [3, 6, 9, 12], [6, 12, 18]), ("2026-12-24", [27, 30, 33, 36], [24, 30, 36, 42])])
        self.assertEqual([(str(day), leads, ends) for day, leads, ends in weather_forecast.plan(midnight + 12 * HOUR)][0],
                         ("2026-12-24", [15, 18, 21, 24], [12, 18, 24, 30]))

    def test_a_new_run_is_kept_as_small_squares(self):
        mask = shapely.box(77.9, 19.9, 80.1, 20.1)
        newest = datetime(2026, 12, 23, tzinfo=UTC)
        record = weather_forecast.refresh(self.cache, mask, NOW, lambda *_: Model(newest))
        self.assertEqual((record["cycle_at"], record["days"]), ("2026-12-23T00:00:00Z", ["2026-12-23", "2026-12-24", "2026-12-25"]))
        self.assertEqual(set(record["tiles"]), {"20-76", "20-80"})
        days = record["tiles"]["20-76"]["20.00,78.00"]
        self.assertEqual(days, [[34, 48, 43, 270, 72, 3], [34, 48, 43, 270, 72, 4], [34, 48, 43, 270, 72, 4]])
        outside_feeds.store(self.cache, weather_forecast.CACHE_FILE, record)
        self.assertIsNone(weather_forecast.refresh(self.cache, mask, NOW, lambda *_: Model(newest)), "The same run is not read twice")
        self.assertIsNone(weather_forecast.refresh(self.cache, mask, NOW, lambda *_: Model(newest - 10 * weather_forecast.MAX_AGE)))
        self.assertIsNotNone(weather_forecast.current_forecast(self.cache, NOW))
        self.assertIsNone(weather_forecast.current_forecast(self.cache, NOW + timedelta(days=2)))


class OutsideFeedTests(unittest.TestCase):
    def test_a_failed_feed_does_not_stop_the_other(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch("official_alerts.refresh", side_effect=OSError), \
                patch("weather_forecast.refresh", return_value={"schema_version": 1, "cycle_at": "x", "tiles": {}}):
            self.assertEqual(outside_feeds.refresh({"alerts", "forecast"}, Path(temp), None, NOW), 1)
            self.assertEqual([path.name for path in Path(temp).iterdir()], [weather_forecast.CACHE_FILE])

    def test_unknown_feeds_are_refused(self):
        self.assertEqual(outside_feeds.chosen_feeds(" alerts, forecast "), {"alerts", "forecast"})
        self.assertEqual(outside_feeds.chosen_feeds(""), set())
        with self.assertRaises(ValueError):
            outside_feeds.chosen_feeds("news")


if __name__ == "__main__":
    unittest.main()
