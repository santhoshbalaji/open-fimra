"""Choose the fires that are large by the rule of the Forest Survey of India.

A fire is large when one satellite pass saw three or more VIIRS hotspots close
together in it (Technical Information Series 1 no 2, 2019). The hotspots of one
pass that lie close together are one cluster, and a fire has at most one cluster
in each pass, so hotspots that lie apart do not add up. Steady heat goes first.

The ledger keeps its own tier. The publisher works out the public label from the
stored clusters and keeps the large fires in a private file. The file fills once,
day by day after the live updates. Then each update reads only changed fires.
"""

import json
import sqlite3
import time
from collections import defaultdict
from contextlib import closing
from datetime import date, datetime, timedelta

from publication_event_inputs import batches, read_changes
from publication_events import LARGE_HOTSPOTS, PRECISION, eligible
from publication_farmland import scoped_shape
from publication_files import digest
from publication_rows import utc_text

FILE = "large-fires-v1.sqlite3"
DAY = timedelta(days=1)
# An update reads at most this many changed fires. The work after it reads the rest.
FIRES_PER_UPDATE = 5000
JUDGE_ROWS = 1000

SCHEMA = """
CREATE TABLE IF NOT EXISTS fires (
    event_id TEXT PRIMARY KEY, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, hotspots INTEGER NOT NULL,
    most INTEGER NOT NULL, tree_cover INTEGER NOT NULL, state INTEGER, district INTEGER,
    longitude REAL, latitude REAL, shown INTEGER
);
CREATE TABLE IF NOT EXISTS outlines (event_id TEXT PRIMARY KEY, outline BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS fires_shown ON fires (shown);
CREATE TABLE IF NOT EXISTS waiting (event_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

VERSIONS = "SELECT version FROM fire_tracking_parameters"
DAYS = f"""
SELECT min(span.first) AS first, max(span.last) AS last FROM ({VERSIONS}) v CROSS JOIN LATERAL (
    SELECT min(day) AS first, max(day) AS last FROM fire_provisional_cluster_links WHERE parameter_version = v.version
) span
"""
# The day index leads to the clusters, and each cluster to its fire.
DAY_FIRES = f"""
SELECT DISTINCT m.event_id
FROM ({VERSIONS}) v
JOIN fire_provisional_cluster_links l ON l.parameter_version = v.version AND l.day = %s AND l.viirs_count >= %s
JOIN fire_event_clusters m ON (m.parameter_version, m.cluster_key) = (l.parameter_version, l.cluster_key)
"""
# Look at the clusters only of fires that the map can show, and at the outline only of the large ones.
FIRES = """
SELECT found.event_id, found.summary, found.most, ST_AsBinary(f.footprint, 'NDR') AS outline
FROM (
    SELECT e.event_id, r.footprint_key,
           r.summary - 'frp_by_sensor' - 'pass_count_by_sensor' - 'status' AS summary, seen.most
    FROM fire_events e
    JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
    CROSS JOIN LATERAL (
        SELECT max(c.viirs_count) AS most
        FROM fire_event_clusters m
        JOIN fire_pass_clusters c ON (c.parameter_version, c.cluster_key) = (m.parameter_version, m.cluster_key)
        WHERE m.event_id = e.event_id
    ) seen
    WHERE e.event_id = ANY(%s) AND e.merged_into IS NULL AND r.footprint_key IS NOT NULL
      AND r.summary->>'tier' IN ('sighting', 'tracked', 'large')
      AND (r.summary->>'viirs_count')::integer >= %s
      AND (r.summary->>'tree_cover_count')::bigint * 2 >= (r.summary->>'viirs_count')::integer
    OFFSET 0
) found
JOIN fire_event_footprints f ON f.footprint_key = found.footprint_key
WHERE found.most >= %s
"""


def begin(db):
    """Read as the publisher does, and never write."""
    db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
    db.execute("SET LOCAL TIME ZONE 'UTC'")
    db.execute("SET LOCAL work_mem = '16MB'")
    db.execute("SET LOCAL jit = off")


class LargeFires:
    def __init__(self, folder, switch=True):
        self.path, self.switch = folder / FILE, switch
        # What update() judged the fires with, for the work after it.
        self.view = None

    def open(self):
        cache = sqlite3.connect(self.path)
        cache.executescript(SCHEMA)
        return closing(cache)

    @staticmethod
    def get(cache, name):
        row = cache.execute("SELECT value FROM state WHERE name = ?", (name,)).fetchone()
        return json.loads(row[0]) if row else None

    @staticmethod
    def put(cache, **values):
        cache.executemany("INSERT OR REPLACE INTO state VALUES (?, ?)",
                          [(name, json.dumps(value)) for name, value in values.items()])

    def ready(self):
        """Report whether the file has held every large fire at least once."""
        if not self.path.is_file():
            return False
        with self.open() as cache:
            return bool(self.get(cache, "ready"))

    def progress(self):
        with self.open() as cache:
            return {"days_left": self.days_left(cache), "waiting": cache.execute("SELECT count(*) FROM waiting").fetchone()[0],
                    "fires": cache.execute("SELECT count(*) FROM fires").fetchone()[0], "ready": bool(self.get(cache, "ready"))}

    def days_left(self, cache):
        first, following = self.get(cache, "first_day"), self.get(cache, "next_day")
        return max(0, (date.fromisoformat(following) - date.fromisoformat(first)).days + 1) if following else 0

    def follow(self, db, cache):
        """Note the fires that changed since the last look."""
        saved = self.get(cache, "watermark")
        dirty, watermark, recovery = read_changes(db, saved, None)
        if saved is None or recovery is not None:
            # Read the whole archive. After a gap in the change marks, look at the known fires again too.
            span = db.execute(DAYS).fetchone()
            if recovery is not None:
                dirty = {event for (event,) in cache.execute("SELECT event_id FROM fires")}
            self.put(cache, first_day=span["first"] and span["first"].isoformat(),
                     next_day=span["last"] and span["last"].isoformat())
        cache.executemany("INSERT OR IGNORE INTO waiting VALUES (?)", ((event,) for event in sorted(dirty)))
        self.put(cache, watermark=watermark)

    def read(self, db, cache, events):
        """Store the large fires among these, and forget the others."""
        for batch in batches(events):
            rows = [row for row in db.execute(FIRES, (batch, LARGE_HOTSPOTS, LARGE_HOTSPOTS)) if eligible(row["summary"])]
            for table in ("fires", "outlines"):
                cache.executemany(f"DELETE FROM {table} WHERE event_id = ?", ((event,) for event in batch))
            cache.executemany("INSERT INTO fires VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)", [(
                row["event_id"], *(utc_text(datetime.fromisoformat(row["summary"][key])) for key in ("first_seen", "last_seen")),
                row["summary"]["viirs_count"], row["most"], row["summary"]["tree_cover_count"],
                row["summary"].get("state_lgd_code"), row["summary"].get("district_lgd_code"),
            ) for row in rows])
            cache.executemany("INSERT INTO outlines VALUES (?, ?)", [(row["event_id"], bytes(row["outline"])) for row in rows])
            cache.executemany("DELETE FROM waiting WHERE event_id = ?", ((event,) for event in batch))

    def read_waiting(self, db, cache, limit):
        self.read(db, cache, [event for (event,) in cache.execute(
            "SELECT event_id FROM waiting ORDER BY event_id LIMIT ?", (limit,))])

    def judge(self, cache, mask, mask_version, sites, steady):
        """Leave out steady heat and fires outside the map, as the fire pages do."""
        view = digest([mask_version, sites, steady.digest if steady else None])
        if self.get(cache, "view") != view:
            cache.execute("UPDATE fires SET shown = NULL")
            self.put(cache, view=view)
        scoped = scoped_shape(mask, sites)
        while rows := cache.execute(
                "SELECT event_id, outline FROM fires JOIN outlines USING (event_id) WHERE shown IS NULL LIMIT ?", (JUDGE_ROWS,)).fetchall():
            public = [(event, shape) for event, outline in rows if (shape := scoped(outline)) is not None]
            hot = steady.holds_each([shape for _, shape in public]) if steady and public else [False] * len(public)
            places = {event: shape.representative_point().coords[0] for (event, shape), held in zip(public, hot) if not held}
            cache.executemany("UPDATE fires SET shown = ?, longitude = ?, latitude = ? WHERE event_id = ?", [
                (event in places, *(round(value, PRECISION) for value in places[event]), event) if event in places
                else (False, None, None, event) for event, _ in rows])

    def update(self, db, mask, mask_version, sites, steady):
        """Follow the ledger inside the publisher's snapshot."""
        with self.open() as cache, cache:
            self.follow(db, cache)
            self.read_waiting(db, cache, FIRES_PER_UPDATE)
            self.finish(cache)
            self.view = mask, mask_version, sites, steady
            self.judge(cache, *self.view)

    def finish(self, cache):
        if not self.days_left(cache) and not cache.execute("SELECT 1 FROM waiting LIMIT 1").fetchone():
            self.put(cache, ready=True)

    def fill(self, db, seconds, *, rest=1.0):
        """Read the archive for a limited time, the newest day first, and rest between the days."""
        started, worked = time.monotonic(), False
        with self.open() as cache:
            while time.monotonic() - started < seconds:
                began = time.monotonic()
                # Each day has a short snapshot, because a long one would hold back the vacuum of a live database.
                with cache, db.transaction():
                    begin(db)
                    if self.get(cache, "watermark") is None:
                        self.follow(db, cache)
                        continue
                    if self.days_left(cache):
                        day = date.fromisoformat(self.get(cache, "next_day"))
                        found = db.execute(DAY_FIRES, (day, LARGE_HOTSPOTS))
                        self.read(db, cache, sorted(row["event_id"] for row in found))
                        self.put(cache, next_day=(day - DAY).isoformat())
                    elif cache.execute("SELECT 1 FROM waiting LIMIT 1").fetchone():
                        self.read_waiting(db, cache, FIRES_PER_UPDATE)
                    else:
                        self.finish(cache)
                        break
                    worked = True
                    if self.view:
                        self.judge(cache, *self.view)
                    self.finish(cache)
                time.sleep(max(0, min(rest * (time.monotonic() - began), seconds - (time.monotonic() - started))))
        state = self.progress()
        if worked:
            print(f"Large fires: {state['fires']:,} found, {state['days_left']:,} days and {state['waiting']:,} changes "
                  f"left, {time.monotonic() - started:.1f}s", flush=True)
        return state

    def rows(self, columns, moved=()):
        """Give the public large fires, without the ones that the farmland rule moves."""
        with self.open() as cache:
            for event, *values in cache.execute(f"SELECT event_id, {columns} FROM fires WHERE shown ORDER BY event_id"):
                if event not in moved:
                    yield event, *values

    def ids(self, moved=()):
        return frozenset(event for event, _ in self.rows("most", moved))

    def months(self, zone, moved=()):
        """Group the fires by the month in India in which a satellite last saw them, the biggest first."""
        found = defaultdict(list)
        for event, state, district, first, last, hotspots, *place in self.rows(
                "state, district, first_seen, last_seen, hotspots, longitude, latitude, most", moved):
            codes = (None if code is None else str(code) for code in (state, district))
            found[datetime.fromisoformat(last).astimezone(zone).date().isoformat()[:7]].append(
                [event, *codes, first, last, hotspots, *place])
        for rows in found.values():
            rows.sort(key=lambda row: (-row[5], row[0]))
        return found

    def facts(self, moved=()):
        """Give the fields that the briefs use to choose the largest fires of a place."""
        return {event: {"id": event, "last_seen": last, "tree_cover_count": trees, "state_lgd_code": state,
                        "district_lgd_code": district}
                for event, last, trees, state, district in self.rows("last_seen, tree_cover, state, district", moved)}
