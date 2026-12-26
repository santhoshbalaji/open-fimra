"""Find the hotspots and fires that the farmland rule counts as heat on other land.

A field pixel is a VIIRS pixel that is mostly cropland, with less than half tree
cover. A fire is moved when each of its hotspots on the map is a field pixel,
and no other hotspot in tree cover is close to it. Nothing in the database
changes. The publisher works out the list again for each snapshot, so a new
member, neighbour or copy can bring a fire back with the same ID and page.
"""

import os
from collections import defaultdict
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, timedelta

from pyproj import Geod
from shapely import Point, STRtree, box, from_wkb, transform

from fire_beside import search_area
from pixel_footprints import FOOTPRINT_VERSION
from publication_event_inputs import DEPENDENT_ALIASES, batches
from publication_events import GRID_TO_WGS84, scoped_footprint
from publication_files import digest, read_json, sync, write_json
from publication_rows import LINK_WINDOW, POINT_SOURCES, ROOT_FIELDS, counted, linked_records

VERSION = "farmland65-v1"
FILE = "farmland.json"
MIN_CROP, MIN_MAPPED = .65, .99
TREE_COVER = 50
NEAR_METRES, NEAR_TIME = 1000, timedelta(hours=24)
# Shares are sums of products, and published positions have rounding errors.
SHARE_ERROR, METRES_ERROR = 1e-9, .01
STEADY_TIERS = ("persistent_stationary_heat", "stationary_heat")
DAY = timedelta(days=1)
WGS84 = Geod(ellps="WGS84")

# Join each field pixel to its hotspot, and to the fire that has one of the hotspot's copies.
FIELD_PIXELS = """
    WITH pixels AS MATERIALIZED (
        SELECT detection_id, observed_at FROM detection_crop_share
        WHERE crop_share >= %(crop)s AND mapped_share >= %(mapped)s
          AND (reference_version, footprint_version) = (%(reference)s, %(footprint)s)
    ), roots AS MATERIALIZED (
        SELECT p.detection_id AS pixel_id, coalesce(l.primary_id, p.detection_id) AS root_id,
               coalesce(l.primary_observed_at, p.observed_at) AS root_at
        FROM pixels p
        LEFT JOIN detection_links l ON (l.detection_id, l.observed_at) = (p.detection_id, p.observed_at)
    )
    SELECT r.*, m.event_id
    FROM roots r
    LEFT JOIN LATERAL (
        SELECT m.event_id
        FROM (
            SELECT r.root_id AS id, r.root_at AS at
            UNION ALL
            SELECT l.detection_id, l.observed_at FROM detection_links l
            WHERE (l.primary_id, l.primary_observed_at) = (r.root_id, r.root_at)
        ) copies
        JOIN fire_event_members m ON (m.detection_id, m.observed_at) = (copies.id, copies.at)
        GROUP BY 1
    ) m ON true
"""
EVENTS = """
    SELECT e.event_id, r.summary->>'tier' AS tier, r.footprint_key
    FROM fire_events e JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
    WHERE e.event_id = ANY(%s) AND e.merged_into IS NULL
"""
# The stored member is the copy that the fire used. Another copy can stand for the hotspot now.
MEMBERS = """
    SELECT m.event_id, coalesce(l.primary_id, m.detection_id) AS root_id,
           coalesce(l.primary_observed_at, m.observed_at) AS root_at
    FROM fire_event_members m
    LEFT JOIN detection_links l ON (l.detection_id, l.observed_at) = (m.detection_id, m.observed_at)
    WHERE m.event_id = ANY(%s)
"""
KEY_ROOTS = f"""
    SELECT d.* FROM unnest(%(ids)s::bigint[], %(times)s::timestamptz[]) AS k(id, at)
    CROSS JOIN LATERAL (
        SELECT {ROOT_FIELDS} FROM detections d
        WHERE (d.id, d.observed_at) = (k.id, k.at) AND d.observed_at >= %(start)s AND d.observed_at < %(end)s
          AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s)
        LIMIT 1
    ) d
"""
# Read only the area around each hotspot, through the point index of the months that matter.
TREES_NEARBY = """
    SELECT DISTINCT r.request, coalesce(l.primary_id, d.id) AS root_id,
           coalesce(l.primary_observed_at, d.observed_at) AS root_at
    FROM unnest(%(requests)s::bigint[], %(stamps)s::timestamptz[], %(areas)s::bytea[]) AS r(request, stamp, area)
    CROSS JOIN LATERAL (
        SELECT d.id, d.observed_at FROM detections d
        WHERE d.workspace_id IS NULL AND d.source = ANY(%(sources)s) AND d.product LIKE 'VIIRS%%'
          AND d.observed_at >= %(first)s AND d.observed_at <= %(last)s
          AND d.observed_at - r.stamp BETWEEN -%(window)s AND %(window)s
          AND d.geom && ST_GeomFromWKB(r.area, 4326)
        OFFSET 0
    ) d
    JOIN LATERAL (
        SELECT FROM detection_enrichment e
        WHERE (e.detection_id, e.observed_at) = (d.id, d.observed_at) AND e.tree_cover_share >= %(trees)s LIMIT 1
    ) e ON true
    LEFT JOIN detection_links l ON (l.detection_id, l.observed_at) = (d.id, d.observed_at)
"""


@dataclass(frozen=True)
class Moved:
    """The hotspots that count as other land, and the fires that have no page, with their revision."""

    hotspots: frozenset = frozenset()
    days: dict = field(default_factory=dict)
    events: dict = field(default_factory=dict)


NOTHING = Moved()


@contextmanager
def key_lookups(db):
    """Join by key. A plan that reads a whole month to find a few rows is slow on a cold disk."""
    settings = ("enable_hashjoin", "enable_mergejoin")
    before = {name: db.execute("SELECT current_setting(%s) AS value", (name,)).fetchone()["value"] for name in settings}
    for name in settings:
        db.execute("SELECT set_config(%s, 'off', true)", (name,))
    yield
    for name, value in before.items():
        db.execute("SELECT set_config(%s, %s, true)", (name, value))


def is_viirs(row):
    return (row["instrument"] or "").upper() == "VIIRS" or (row["product"] or "").startswith("VIIRS")


def hotspots(db, roots, selection):
    """Read hotspots by key, as the map reads them by day. Give the chosen record and if it is on the map."""
    if not roots:
        return {}
    ids, times = zip(*sorted(roots))
    found = {}
    for hotspot_id, _, _, best, fixed_heat in linked_records(
        db, KEY_ROOTS, min(times), max(times) + timedelta(microseconds=1), selection["threshold"], selection["sites"],
        selection["mask"], ids=list(ids), times=list(times),
    ):
        if is_viirs(best):
            found[hotspot_id] = best, bool(counted(best)) and not fixed_heat
    return found


def near_trees(db, centres, selection):
    """Name the units with a mapped hotspot in tree cover close to one of their hotspots."""
    if not centres:
        return set()
    stamps = [best["anchor_time"] for _, best in centres]
    window = NEAR_TIME + LINK_WINDOW
    margin = NEAR_METRES + 10
    rows = db.execute(TREES_NEARBY, dict(
        requests=list(range(len(centres))), stamps=stamps, sources=list(POINT_SOURCES), trees=TREE_COVER, window=window,
        first=min(stamps) - window, last=max(stamps) + window,
        areas=[search_area([Point(best["longitude"], best["latitude"])], margin).wkb for _, best in centres],
    )).fetchall()
    trees = {root: best for root, (best, mapped) in hotspots(
        db, {(row["root_id"], row["root_at"]) for row in rows}, selection).items()
        if mapped and best["tree_cover_share"] >= TREE_COVER}
    held = set()
    for row in rows:
        unit, best = centres[row["request"]]
        tree = trees.get(row["root_id"])
        if tree is None or unit in held or abs(tree["anchor_time"] - best["anchor_time"]) > NEAR_TIME:
            continue
        _, _, metres = WGS84.inv(best["longitude"], best["latitude"], tree["longitude"], tree["latitude"])
        if metres <= NEAR_METRES + METRES_ERROR:
            held.add(unit)
    return held


def steady_units(db, units, chosen, selection, steady):
    """Name the units that the map already lists as steady heat. Those rules come first."""
    held = {unit for unit in units if unit.tier in STEADY_TIERS}
    if not steady:
        return held
    fires = defaultdict(list)
    for unit in units - held:
        if unit.footprint_key:
            fires[unit.footprint_key].append(unit)
    shapes = []
    if fires:
        for row in db.execute("""
            SELECT footprint_key, ST_AsBinary(footprint, 'NDR') AS wkb
            FROM fire_event_footprints WHERE footprint_key = ANY(%s)
        """, (sorted(fires),)):
            # The fire page uses the same outline.
            shape = selection["scoped"](row["wkb"])
            if shape is not None:
                shapes.extend((unit, shape) for unit in fires[row["footprint_key"]])
    single = {best["id"]: (unit, best) for unit in units - held if unit.event_id is None for best in chosen[unit]}
    if single:
        for row in db.execute("""
            SELECT e.detection_id, ST_AsBinary(e.generated_footprint, 'NDR') AS wkb
            FROM unnest(%s::bigint[], %s::timestamptz[]) AS k(id, at)
            JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (k.id, k.at)
        """, (list(single), [best["observed_at"] for _, best in single.values()])):
            if row["wkb"] is not None:
                shapes.append((single[row["detection_id"]][0], from_wkb(row["wkb"])))
    if shapes:
        found = steady.holds_each([shape for _, shape in shapes])
        held.update(unit for (unit, _), inside in zip(shapes, found) if inside)
    return held


@dataclass(frozen=True, eq=False)
class Unit:
    """A fire, or a hotspot without a fire."""

    key: str
    roots: frozenset
    pixels: frozenset
    event_id: str | None = None
    tier: str | None = None
    footprint_key: str | None = None

    def token(self, revisions):
        times = [at for _, at in self.roots]
        day, last = min(times).astimezone(UTC).date() - DAY, max(times).astimezone(UTC).date() + DAY
        near = []
        while day <= last:
            near.append(revisions.get(day))
            day += DAY
        return digest([self.tier, self.footprint_key, sorted(self.pixels), sorted(root for root, _ in self.roots), near])


def read_units(db, reference_version):
    pixels = defaultdict(set)
    for row in db.execute(FIELD_PIXELS, dict(
        crop=MIN_CROP - SHARE_ERROR, mapped=MIN_MAPPED - SHARE_ERROR,
        reference=reference_version, footprint=FOOTPRINT_VERSION,
    )):
        pixels[row["event_id"], *((None, None) if row["event_id"] else (row["root_id"], row["root_at"]))].add(row["pixel_id"])
    units = [Unit(f"hotspot:{root}", frozenset({(root, at)}), frozenset(ids))
             for (event_id, root, at), ids in pixels.items() if event_id is None]
    for batch in batches(sorted({event_id for event_id, *_ in pixels if event_id})):
        roots = defaultdict(set)
        for row in db.execute(MEMBERS, (batch,)):
            roots[row["event_id"]].add((row["root_id"], row["root_at"]))
        for row in db.execute(EVENTS, (batch,)):
            event_id = row["event_id"]
            units.append(Unit(event_id, frozenset(roots[event_id]), frozenset(pixels[event_id, None, None]),
                              event_id, row["tier"], row["footprint_key"]))
    return units


def judge(db, units, selection, steady):
    """Give, for each unit, if it moves and the hotspots on the map that go with it."""
    found = hotspots(db, set().union(*(unit.roots for unit in units)), selection)
    members, mapped, open_units = {}, {}, set()
    for unit in units:
        rows = [found[root] for root, _ in unit.roots if root in found]
        members[unit] = [best for best, _ in rows]
        mapped[unit] = [best for best, on_map in rows if on_map]
        if mapped[unit] and all(best["id"] in unit.pixels and best["tree_cover_share"] < TREE_COVER
                                for best in mapped[unit]):
            open_units.add(unit)
    open_units -= steady_units(db, open_units, mapped, selection, steady)
    open_units -= near_trees(db, [(unit, best) for unit in open_units for best in members[unit]], selection)
    return {unit: [unit in open_units, sorted([best["hotspot_id"], best["anchor_time"].astimezone(UTC).date().isoformat()]
                                              for best in mapped[unit])] for unit in units}


def scoped_shape(mask, sites):
    """Clip a fire's outline to the map, as its page does."""
    fixed = STRtree([transform(box(x * 500, y * 500, (x + 1) * 500, (y + 1) * 500),
                               GRID_TO_WGS84.transform, interleaved=False) for x, y in sites])
    return lambda wkb: scoped_footprint(wkb, mask, fixed)


def moved_hotspots(db, threshold, sites, mask, mask_version, reference_version, steady=None, work=None):
    """Apply the rule in the publisher's snapshot. Judge again only the fires with changed data near them."""
    selection = dict(threshold=threshold, sites=sites, mask=mask, scoped=scoped_shape(mask, sites))
    policy = digest([VERSION, threshold, sites, mask_version, reference_version, FOOTPRINT_VERSION,
                     steady.digest if steady else None])
    path = work / FILE if work else None
    saved = read_json(path) if path and path.is_file() else {}
    known = saved["units"] if saved.get("policy") == policy else {}
    revisions = {row["day"]: row["tokens"] for row in db.execute("""
        SELECT day, array_agg(relation || ':' || revision::text ORDER BY relation) AS tokens
        FROM fire_map_publish_days GROUP BY day
    """)}
    results = {}
    with key_lookups(db):
        units = read_units(db, reference_version)
        changed = []
        for unit in units:
            token = unit.token(revisions)
            if unit.key in known and known[unit.key][0] == token:
                results[unit.key] = known[unit.key]
            else:
                changed.append((unit, token))
        changed.sort(key=lambda item: (min(at for _, at in item[0].roots), item[0].key))
        for batch in batches(changed):
            verdicts = judge(db, [unit for unit, _ in batch], selection, steady)
            results.update((unit.key, [token, *verdicts[unit]]) for unit, token in batch)
        moved = {unit for unit in units if results[unit.key][1]}
        kept = {hotspot for unit in units if unit not in moved for hotspot, _ in results[unit.key][2]}
        hotspot_days = {hotspot: day for unit in moved for hotspot, day in results[unit.key][2] if hotspot not in kept}
        events = moved_events(db, sorted(unit.event_id for unit in moved if unit.event_id))
    if path and (saved.get("policy") != policy or known != results):
        temporary = path.with_name(f".{FILE}")
        write_json(temporary, {"policy": policy, "units": dict(sorted(results.items()))})
        sync(temporary)
        os.replace(temporary, path)
        sync(work)
    days = defaultdict(list)
    for hotspot, day in sorted(hotspot_days.items()):
        days[day].append(hotspot)
    return Moved(frozenset(hotspot_days), dict(days), events)


def moved_events(db, event_ids):
    """Add the old IDs that lead to a moved fire. Their redirects go away with its page."""
    if not event_ids:
        return {}
    hidden = sorted({row["event_id"] for row in db.execute(DEPENDENT_ALIASES, (event_ids,))})
    return {row["event_id"]: row["current_revision"] for row in db.execute(
        "SELECT event_id, current_revision FROM fire_events WHERE event_id = ANY(%s) ORDER BY event_id", (hidden,))}
