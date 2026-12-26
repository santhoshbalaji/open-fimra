"""Materialize provisional fire groups and coarse diagnostics in shadow mode."""

import argparse
import hashlib
import json
import logging
import math
import os
import time
from datetime import UTC, date, datetime, timedelta

import psycopg
from psycopg.rows import dict_row
from pyproj import Transformer
from shapely import STRtree, box, from_wkb, transform

from fire_clusters import (
    BACKFILL_PAUSE, DAY, LIVE_INTERVAL, LOCK as CLUSTER_LOCK, MAX_DAY_ROWS, PAGE_SIZE, VERSION, transaction_settings,
    use_backfill_timeout, utc_days,
)
from fire_link_geometry import SAME_PASS, Cluster, Coarse, coarse_links, group_attributes, temporal_links
from publication_rows import LINK_WINDOW, as_datetime, settings
from tracking_geometry import projected
from tracking_observations import TRACKING_ROWS, observation, observation_key, observation_pages

LOCK = 21057
LOGGER = logging.getLogger(__name__)
POLAR_SOURCES = ["firms", "cdse"]
POLAR_INSTRUMENTS = {"MODIS", "SLSTR"}
METEOSAT_RULE = "iodc-large-v1"
GRID_FROM_WGS84 = Transformer.from_crs(4326, 6933, always_xy=True)
CLUSTER_COLUMNS = """
    parameter_version, day, cluster_key, pass_key, observed_at, group_key, previous_cluster_key, outcome,
    candidate_group_keys, viirs_count, tree_cover_count, fixed_heat, min_x, min_y, max_x, max_y
"""
COARSE_COLUMNS = """
    parameter_version, day, observation_key, detection_id, observed_at, instrument, outcome, group_key,
    candidate_group_keys, usable_footprint
"""
GROUP_COLUMNS = """
    parameter_version, group_key, first_observed_at, last_observed_at, pass_count, viirs_count,
    tree_cover_count, extent_m, fixed_heat, tier, public_eligible
"""
CLUSTER_INPUT = """
    SELECT c.cluster_key, c.pass_key, c.link_observed_at, c.link_footprint, c.fixed_heat, c.viirs_count,
           (c.tree_cover->>'at_or_above_threshold')::integer AS tree_cover_count {extra}
    FROM fire_pass_clusters c {join}
    WHERE c.parameter_version = %(version)s AND c.sealed
      AND c.link_observed_at >= %(start)s AND c.link_observed_at < %(end)s
    ORDER BY c.link_observed_at, c.cluster_key
    LIMIT %(limit)s
"""


def parameters_for(db, version):
    row = db.execute("SELECT parameters FROM fire_tracking_parameters WHERE version = %s", (version,)).fetchone()
    if not row:
        raise ValueError("The requested Fire Map tracking version is missing")
    return row["parameters"]


def cluster_inputs(db, version, start, end, *, assigned=False):
    join = """
        JOIN fire_provisional_cluster_links l
          ON (l.parameter_version, l.cluster_key, l.observed_at) =
             (c.parameter_version, c.cluster_key, c.link_observed_at)
         AND l.day = (c.link_observed_at AT TIME ZONE 'UTC')::date
         AND l.day BETWEEN %(first_day)s AND %(last_day)s
    """ if assigned else ""
    query = CLUSTER_INPUT.format(extra=", l.group_key" if assigned else "", join=join)
    days = (end.date() - start.date()).days + 1
    limit = MAX_DAY_ROWS * days
    params = dict(version=version, start=start, end=end, first_day=start.date(), last_day=end.date(), limit=limit + 1)
    result = []
    with db.cursor("fire_link_input") as cursor:
        cursor.itersize = PAGE_SIZE
        for row in cursor.execute(query, params):
            if len(result) == limit:
                raise ValueError("The UTC window exceeded the sealed cluster row budget")
            cluster = Cluster(row["cluster_key"], row["pass_key"], row["link_observed_at"].timestamp(),
                              from_wkb(row["link_footprint"]), row["fixed_heat"], row["viirs_count"],
                              row["tree_cover_count"])
            result.append((cluster, row["group_key"]) if assigned else cluster)
    return result


def meteosat_inputs(db, start, sites):
    # Only native IODC grid cells enter the pilot. Use the same grid cell
    # across scans, including the adjacent UTC days, to screen repeated heat.
    query = """
        WITH persistent AS (
            SELECT line, pixel
            FROM lsasaf_footprints
            WHERE slot >= %(start)s - interval '1 day' AND slot < %(end)s + interval '1 day'
            GROUP BY line, pixel
            HAVING max(slot) - min(slot) >= interval '24 hours'
               AND count(DISTINCT date_bin(interval '6 hours', slot, timestamptz '2000-01-01 UTC')) >= 4
        )
        SELECT f.detection_id AS id, f.slot AS observed_at, d.source, d.source_key,
               ST_AsBinary(f.footprint, 'NDR') AS footprint
        FROM lsasaf_footprints f
        JOIN LATERAL (
            SELECT d.source, d.source_key FROM detections d
            WHERE (d.id, d.observed_at) = (f.detection_id, f.slot) AND d.workspace_id IS NULL
              AND d.source = 'lsasaf' AND d.product = 'SEVIRI_IODC_FRP'
              AND d.satellite = 'Meteosat-9' AND d.instrument = 'SEVIRI'
            LIMIT 1
        ) d ON true
        LEFT JOIN persistent p USING (line, pixel)
        WHERE f.slot >= %(start)s AND f.slot < %(end)s AND p.line IS NULL
          AND f.slot = date_bin(interval '15 minutes', f.slot, timestamptz '2000-01-01 UTC')
        ORDER BY f.slot, f.detection_id
        LIMIT %(limit)s
    """
    fixed = STRtree([box(x * 500, y * 500, (x + 1) * 500, (y + 1) * 500) for x, y in sites])
    with db.cursor("meteosat_link_input") as cursor:
        cursor.itersize = PAGE_SIZE
        rows = cursor.execute(query, dict(start=start, end=start + DAY, limit=MAX_DAY_ROWS + 1))
        for count, row in enumerate(rows, start=1):
            if count > MAX_DAY_ROWS:
                raise ValueError("A UTC day exceeded the Meteosat observation row budget")
            if len(fixed):
                footprint = transform(from_wkb(row["footprint"]), GRID_FROM_WGS84.transform, interleaved=False)
                if len(fixed.query(footprint, predicate="intersects")):
                    continue
            yield Coarse(observation_key(row), "SEVIRI", row["observed_at"].timestamp(),
                         projected(row["footprint"])), row["id"], row["observed_at"]


def coarse_inputs(db, day, threshold, meteosat, *, sites=()):
    instruments = sorted(POLAR_INSTRUMENTS)
    query = TRACKING_ROWS.format(
        root_filter="AND upper(coalesce(nullif(d.instrument, ''), split_part(d.product, '_', 1))) = "
                    "ANY(%(instruments)s)",
        footprint="e.generated_footprint", native_join="",
    )
    start = as_datetime(day)
    now = db.execute("SELECT transaction_timestamp() AS now").fetchone()["now"]
    # The common reader follows primary aliases, including those straddling UTC midnight.
    threshold = dict(threshold, instruments=instruments)
    mark = {"high_id": 2**63 - 1, "in_flight": []}
    count = 0
    for page in observation_pages(db, query, start, start + DAY, now, mark, POLAR_SOURCES,
                                  threshold, set(), None, PAGE_SIZE):
        count += len(page)
        if count > MAX_DAY_ROWS:
            raise ValueError("A UTC day exceeded the coarse observation row budget")
        for root, aliases in page:
            row = observation(root, aliases, set())
            if row["instrument"] in instruments:
                yield Coarse(row["key"], row["instrument"], row["observed_at"].timestamp(),
                             projected(row["footprint"])), row["id"], row["observed_at"]
    if meteosat:
        for count, row in enumerate(meteosat_inputs(db, start, sites), start=count + 1):
            if count > MAX_DAY_ROWS:
                raise ValueError("A UTC day exceeded the coarse observation row budget")
            yield row


def large_group_keys(db, version, keys):
    return {row["group_key"] for row in db.execute("""
        SELECT group_key FROM fire_provisional_groups
        WHERE parameter_version = %s AND group_key = ANY(%s) AND tier = 'large'
    """, (version, sorted(keys)))}


# A pass key starts with the name of the satellite. One satellite pass can have more than one key.
PASS_STARTS = """
    SELECT l.*, coalesce(observed_at - lag(observed_at) OVER (
               PARTITION BY parameter_version, group_key, split_part(pass_key, '|', 1) ORDER BY observed_at
           ) > %(same_pass)s, true) AS starts_pass
    FROM fire_provisional_cluster_links l
    WHERE parameter_version = %(version)s AND group_key = ANY(%(keys)s)
"""


def save_groups(db, version, keys, parameters):
    db.execute("DELETE FROM fire_provisional_groups WHERE parameter_version = %s AND group_key = ANY(%s)",
               (version, keys))
    with db.cursor("fire_link_groups") as cursor:
        cursor.itersize = PAGE_SIZE
        cursor.execute(f"""
            SELECT group_key, min(observed_at) AS first_at, max(observed_at) AS last_at,
                   count(*) FILTER (WHERE starts_pass) AS passes,
                   sum(viirs_count) AS viirs, sum(tree_cover_count) AS eligible, bool_or(fixed_heat) AS fixed,
                   min(min_x) AS x0, min(min_y) AS y0, max(max_x) AS x1, max(max_y) AS y1
            FROM ({PASS_STARTS}) links
            GROUP BY group_key
        """, dict(version=version, keys=keys, same_pass=SAME_PASS))
        # Fetch in chunks because COPY and cursor fetches cannot share the connection at the same time.
        while rows := cursor.fetchmany(PAGE_SIZE):
            with db.cursor().copy(f"COPY fire_provisional_groups ({GROUP_COLUMNS}) FROM STDIN") as stream:
                for row in rows:
                    extent, tier, eligible = group_attributes(
                        parameters, row["passes"], row["viirs"], row["eligible"], row["fixed"],
                        (row["x0"], row["y0"], row["x1"], row["y1"]),
                    )
                    stream.write_row((version, row["group_key"], row["first_at"], row["last_at"], row["passes"],
                                      row["viirs"], row["eligible"], extent, row["fixed"], tier, eligible))


COUNT_CLUSTERS = """
    UPDATE fire_pass_clusters c
    SET tree_cover = jsonb_set(c.tree_cover, '{at_or_above_threshold}', to_jsonb(n.counted))
    FROM (
        SELECT l.cluster_key, count(*) FILTER (
            WHERE (e.tree_cover_share >= %(tree_cover_threshold)s
                   OR e.tree_cover_share IS NOT NULL AND forest.detection_id IS NOT NULL)
              AND steady.detection_id IS NULL
              AND (e.reference_version, e.share_method_version) = (%(reference_version)s, %(share_method_version)s)
        ) AS counted
        FROM fire_provisional_cluster_links l
        JOIN fire_cluster_members m USING (parameter_version, cluster_key)
        LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (m.detection_id, m.observed_at)
        LEFT JOIN detection_recorded_forest forest ON (forest.detection_id, forest.observed_at) = (m.detection_id, m.observed_at)
        LEFT JOIN detection_steady_heat steady ON (steady.detection_id, steady.observed_at) = (m.detection_id, m.observed_at)
        WHERE l.parameter_version = %(tracking)s AND l.day = %(day)s
        GROUP BY l.cluster_key
    ) n
    WHERE (c.parameter_version, c.cluster_key) = (%(tracking)s, n.cluster_key)
      AND (c.tree_cover->>'at_or_above_threshold')::integer <> n.counted
"""
COUNT_LINKS = """
    UPDATE fire_provisional_cluster_links l
    SET tree_cover_count = (c.tree_cover->>'at_or_above_threshold')::integer
    FROM fire_pass_clusters c
    WHERE (c.parameter_version, c.cluster_key) = (l.parameter_version, l.cluster_key)
      AND l.parameter_version = %s AND l.day = %s
      AND l.tree_cover_count <> (c.tree_cover->>'at_or_above_threshold')::integer
    RETURNING l.group_key
"""


def miscounted_passes(db, version, day):
    keys = [row["group_key"] for row in db.execute("""
        SELECT DISTINCT g.group_key
        FROM fire_provisional_cluster_links l JOIN fire_provisional_groups g USING (parameter_version, group_key)
        WHERE l.parameter_version = %s AND l.day = %s AND g.pass_count > 1
    """, (version, day))]
    return [row["group_key"] for row in db.execute(f"""
        SELECT group_key FROM ({PASS_STARTS}) links JOIN fire_provisional_groups g USING (parameter_version, group_key)
        GROUP BY group_key, g.pass_count HAVING count(*) FILTER (WHERE starts_pass) <> g.pass_count
    """, dict(version=version, keys=keys, same_pass=SAME_PASS))]


def recount_day(db, version, day, parameters):
    """Count again which hotspots of a past day count, and the passes that saw each fire.

    Use it after the marks of recorded forest or steady heat change, or after a change to the
    rule for one pass. It does not link the fires again. Only fires with a new count go back to
    the event worker.
    """
    with db.transaction():
        transaction_settings(db)
        # The cluster worker and the link worker both wait for the next turn.
        for lock in (CLUSTER_LOCK, LOCK):
            if not db.execute("SELECT pg_try_advisory_xact_lock(%s) AS ok", (lock,)).fetchone()["ok"]:
                return None
        threshold, _ = settings(db)
        db.execute(COUNT_CLUSTERS, dict(threshold, tracking=version, day=day))
        keys = {row["group_key"] for row in db.execute(COUNT_LINKS, (version, day))}
        keys.update(miscounted_passes(db, version, day))
        keys = sorted(keys)
        if keys:
            save_groups(db, version, keys, parameters)
        return len(keys)


def recount(db, version, days, parameters, pause):
    for day in days:
        while (count := recount_day(db, version, day, parameters)) is None:
            time.sleep(pause)
        LOGGER.info("Recounted UTC day %s (%s fires changed)", day, count)
        time.sleep(pause)


def process_links(db, version, day, parameters, state, meteosat):
    revision = state["revision"]
    if state["needs_link"] is False and state["viirs_revision"] == revision:
        if state["refreshed"] != state["rechecked"]:
            # The clusters are unchanged. Updating this mark queues their events.
            db.execute("""
                UPDATE fire_link_days SET rechecked = %s::xid8 WHERE (parameter_version, day) = (%s, %s)
            """, (state["refreshed"], version, day))
        return False
    start = as_datetime(day)
    window = timedelta(hours=parameters["maximum_gap_hours"])
    current = cluster_inputs(db, version, start, start + DAY)
    previous = cluster_inputs(db, version, start - window, start, assigned=True)
    previous_assignments = db.execute("""
        DELETE FROM fire_provisional_cluster_links
        WHERE parameter_version = %s AND (day = %s OR cluster_key = ANY(%s))
        RETURNING day, cluster_key, group_key
    """, (version, day, [cluster.key for cluster in current])).fetchall()
    before = {row["cluster_key"]: row["group_key"] for row in previous_assignments if row["day"] == day}
    displaced = sorted({row["day"] for row in previous_assignments if row["day"] != day})
    occupied = {(row["group_key"], row["pass_key"]) for row in db.execute("""
        SELECT group_key, pass_key FROM fire_provisional_cluster_links
        WHERE parameter_version = %s AND day < %s AND pass_key = ANY(%s)
    """, (version, day, sorted({cluster.pass_key for cluster in current})))}
    after = {}
    with db.cursor().copy(f"COPY fire_provisional_cluster_links ({CLUSTER_COLUMNS}) FROM STDIN") as stream:
        for cluster, link in temporal_links(current, previous, occupied, parameters):
            after[cluster.key] = link.group
            stream.write_row((version, day, cluster.key, cluster.pass_key, datetime.fromtimestamp(cluster.observed, UTC),
                              link.group, link.previous, link.outcome, list(link.candidates), cluster.viirs, cluster.eligible,
                              cluster.fixed, *cluster.shape.bounds))
    keys = sorted({row["group_key"] for row in previous_assignments} | set(after.values()))
    if keys:
        previously_large = large_group_keys(db, version, keys) if meteosat else set()
        save_groups(db, version, keys, parameters)
        if meteosat and (changed_tiers := previously_large ^ large_group_keys(db, version, keys)):
            # A later VIIRS pass can promote or demote an event. Revisit each
            # earlier anchor's Meteosat window, even outside the live sweep.
            halo = timedelta(days=math.ceil(parameters["meteosat_match_hours"] / 24))
            db.execute("""
                UPDATE fire_link_days d SET coarse_token = NULL
                FROM (
                    SELECT DISTINCT day FROM fire_provisional_cluster_links
                    WHERE parameter_version = %s AND group_key = ANY(%s)
                ) anchors
                WHERE d.parameter_version = %s AND d.coarse_token IS NOT NULL
                  AND d.day BETWEEN anchors.day - %s AND anchors.day + %s
            """, (version, sorted(changed_tiers), version, halo, halo))

    db.execute("""
        INSERT INTO fire_link_days (parameter_version, day, viirs_revision, needs_link, rechecked)
        VALUES (%s, %s, %s::xid8, false, %s::xid8)
        ON CONFLICT (parameter_version, day) DO UPDATE
          SET viirs_revision = excluded.viirs_revision, needs_link = false, rechecked = excluded.rechecked
    """, (version, day, revision, state["refreshed"]))
    if displaced:
        # A provider can replace a representative on the other side of UTC
        # midnight. Retract its old assignment and revisit that day as well.
        db.execute("""
            UPDATE fire_link_days SET needs_link = true, coarse_token = NULL
            WHERE parameter_version = %s AND day = ANY(%s)
        """, (version, displaced))
    if before != after or state["viirs_revision"] != revision:
        db.execute("""
            UPDATE fire_link_days SET needs_link = true
            WHERE parameter_version = %s AND day > %s AND day <= %s
        """, (version, day, day + timedelta(days=math.ceil(window / DAY))))
        hours = max(parameters["coarse_match_hours"], parameters["meteosat_match_hours"])
        # Aliases can shift the representative clock across UTC midnight.
        halo = timedelta(days=math.ceil((timedelta(hours=hours) + LINK_WINDOW) / DAY))
        db.execute("""
            UPDATE fire_link_days SET coarse_token = NULL
            WHERE parameter_version = %s AND day BETWEEN %s AND %s
        """, (version, day - halo, day + halo))
    return len(after)


def process_coarse(db, version, day, parameters, state, meteosat):
    threshold, sites = settings(db)
    revisions = db.execute("""
        SELECT day, relation, revision::text FROM fire_map_publish_days
        WHERE day BETWEEN %s AND %s ORDER BY day, relation
    """, (day - DAY, day + DAY)).fetchall()
    policy = [METEOSAT_RULE, sites] if meteosat else False
    token = hashlib.sha256(json.dumps([threshold, revisions, policy], sort_keys=True, default=str).encode()).hexdigest()
    if state["coarse_token"] == token:
        return False

    count = 0
    # Build the coarse index once per day and stream the inputs to COPY after
    # releasing the upstream observation cursors.
    rows = list(coarse_inputs(db, day, threshold, meteosat, sites=sites))
    assigned = []
    if rows:
        start = min(row[2] for row in rows)
        end = max(row[2] for row in rows)
        hours = max(parameters["coarse_match_hours"], parameters["meteosat_match_hours"])
        halo = timedelta(hours=hours)
        assigned = cluster_inputs(db, version, start - halo, end + halo + timedelta(microseconds=1), assigned=True)
    large = large_group_keys(db, version, {group for _, group in assigned}) if meteosat else set()
    db.execute("DELETE FROM fire_provisional_coarse_links WHERE (parameter_version, day) = (%s, %s)",
               (version, day))
    with db.cursor().copy(f"COPY fire_provisional_coarse_links ({COARSE_COLUMNS}) FROM STDIN") as stream:
        outcomes = coarse_links((row[0] for row in rows), assigned, parameters, large_groups=large)
        for (_, detection_id, observed_at), (observation, (outcome, group, keys)) in zip(rows, outcomes, strict=True):
            stream.write_row((version, day, observation.key, detection_id, observed_at, observation.instrument,
                              outcome, group, list(keys), observation.shape is not None))
            count += 1
    db.execute("""
        INSERT INTO fire_link_days (parameter_version, day, coarse_token) VALUES (%s, %s, %s)
        ON CONFLICT (parameter_version, day) DO UPDATE SET coarse_token = excluded.coarse_token
    """, (version, day, token))
    return count


def process_day(db, version, day, parameters, *, coarse=False, meteosat=False):
    with db.transaction():
        transaction_settings(db)
        if not db.execute("SELECT pg_try_advisory_xact_lock(%s) AS ok", (LOCK,)).fetchone()["ok"]:
            return None
        state = db.execute("""
            SELECT i.revision::text, i.refreshed::text, l.viirs_revision::text, l.needs_link, l.coarse_token,
                   l.rechecked::text
            FROM (VALUES (%s::text, %s::date)) d(parameter_version, day)
            LEFT JOIN fire_link_input_days i USING (parameter_version, day)
            LEFT JOIN fire_link_days l USING (parameter_version, day)
        """, (version, day)).fetchone()
        if coarse:
            return process_coarse(db, version, day, parameters, state, meteosat)
        return process_links(db, version, day, parameters, state, meteosat)


def connect():
    url = os.getenv("FIMRA_DATABASE_URL")
    if not url:
        raise ValueError("Set the dedicated cluster worker FIMRA_DATABASE_URL")
    return psycopg.connect(url, row_factory=dict_row, autocommit=True, application_name="fimra-provisional-links",
                           connect_timeout=10)


def archive_pending(db, version, before, *, coarse):
    condition = "l.coarse_token IS NULL" if coarse else ("l.needs_link OR l.viirs_revision IS DISTINCT FROM i.revision "
                                                             "OR l.rechecked IS DISTINCT FROM i.refreshed")
    row = db.execute(f"""
        SELECT l.day FROM fire_link_days l LEFT JOIN fire_link_input_days i USING (parameter_version, day)
        WHERE l.parameter_version = %s AND l.day < %s AND ({condition}) ORDER BY l.day LIMIT 1
    """, (version, before)).fetchone()
    return [row["day"]] if row else []


def run_days(db, version, days, parameters, *, coarse, meteosat, pause=0):
    for day in days:
        count = process_day(db, version, day, parameters, coarse=coarse, meteosat=meteosat)
        while pause and count is None:
            time.sleep(pause)
            count = process_day(db, version, day, parameters, coarse=coarse, meteosat=meteosat)
        if type(count) is int:
            LOGGER.info("Refreshed UTC day %s (%s %s)", day, count, "coarse observations" if coarse else "clusters")
            if pause:
                time.sleep(pause)


def watch(version, meteosat):
    while True:
        try:
            today = datetime.now(UTC).date()
            start = today - 3 * DAY
            with connect() as db:
                parameters = parameters_for(db, version)
                for coarse in (False, True):
                    days = archive_pending(db, version, start, coarse=coarse)
                    days.extend(utc_days(start, today + DAY))
                    run_days(db, version, days, parameters, coarse=coarse, meteosat=meteosat)
        except psycopg.Error as error:
            LOGGER.error("Link database error (%s)", error.sqlstate or type(error).__name__)
        except ValueError as error:
            LOGGER.error("Link worker paused (%s)", error)
        time.sleep(LIVE_INTERVAL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("watch")
    for name in ("backfill", "recount"):
        archive = commands.add_parser(name)
        archive.add_argument("--from", dest="start", required=True, type=date.fromisoformat)
        archive.add_argument("--to", dest="end", required=True, type=date.fromisoformat)
        archive.add_argument("--pause-seconds", type=float, default=BACKFILL_PAUSE)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    version = os.getenv("FIMRA_FIRE_TRACKING_VERSION") or VERSION
    meteosat = os.getenv("FIMRA_LINK_METEOSAT_ENABLED", "").lower() in {"1", "true"}
    try:
        if not os.getenv("FIMRA_DATABASE_URL"):
            raise ValueError("Set the dedicated cluster worker FIMRA_DATABASE_URL")
        if args.mode == "watch":
            watch(version, meteosat)
        else:
            if args.start >= args.end or args.end > datetime.now(UTC).date() + DAY:
                parser.error("Choose a nonempty UTC archive range through at most the current day")
            if not math.isfinite(args.pause_seconds) or args.pause_seconds < BACKFILL_PAUSE:
                parser.error(f"Allow at least {BACKFILL_PAUSE} seconds between backfill work units")
            use_backfill_timeout()
            with connect() as db:
                parameters = parameters_for(db, version)
                if args.mode == "recount":
                    recount(db, version, utc_days(args.start, args.end), parameters, args.pause_seconds)
                    return 0
                for coarse in (False, True):
                    run_days(db, version, utc_days(args.start, args.end), parameters, coarse=coarse,
                             meteosat=meteosat, pause=args.pause_seconds)
    except psycopg.Error as error:
        LOGGER.error("Link database error (%s)", error.sqlstate or type(error).__name__)
        return 1
    except ValueError as error:
        LOGGER.error("Link worker stopped (%s)", error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
