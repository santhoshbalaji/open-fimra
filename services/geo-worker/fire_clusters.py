"""Materialize VIIRS pass clusters in the public PostGIS stack."""

import argparse
import hashlib
import json
import logging
import math
import os
import time
from collections import defaultdict
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg.types.range import Range
from shapely import Point, set_srid, to_wkb

from fire_cluster_geometry import components
from fire_pass_evidence import GRACE, PRODUCTS
from publication_rows import SOURCES, as_datetime, settings
from tracking_geometry import geographic_union, inverse
from tracking_observations import INVENTORY, TRACKING_ROWS, Inventory, observation, observation_pages

VERSION = "calibration-v1"
LOCK = 21056
DAY = timedelta(days=1)
PASS_SPAN = timedelta(hours=2)  # Longer than a VIIRS orbit, native granule, or inferred slot.
HALO = timedelta(hours=2, minutes=15)
MAX_HALO = timedelta(hours=6)
MAX_DAY_ROWS = 100_000
PAGE_SIZE = 2048
LIVE_GRACE = GRACE["firms_nrt"]
LIVE_INTERVAL = 60
# Live work units stay short. Archive backfills read dense historical days on a
# shared database, so they get a longer limit. Both accept PostgreSQL durations.
LIVE_STATEMENT_TIMEOUT = os.getenv("FIMRA_FIRE_STATEMENT_TIMEOUT", "90s")
BACKFILL_STATEMENT_TIMEOUT = os.getenv("FIMRA_FIRE_BACKFILL_STATEMENT_TIMEOUT", "20min")
statement_timeout = LIVE_STATEMENT_TIMEOUT
BACKFILL_PAUSE = 2
LOGGER = logging.getLogger(__name__)

VIIRS_PAGE = TRACKING_ROWS.format(
    root_filter="AND upper(coalesce(nullif(d.instrument, ''), split_part(d.product, '_', 1))) = 'VIIRS'",
    footprint="e.generated_footprint", native_join="",
)
CLUSTER_COLUMNS = """
    parameter_version, cluster_key, pass_key, pass_id, pass_method, satellite, input_window,
    footprint, centroid, viirs_count, footprint_methods, frp_by_sensor, tree_cover, fixed_heat,
    state_lgd_code, state_name, district_lgd_code, district_name, sealed, link_observed_at, link_footprint
"""
MEMBER_COLUMNS = "parameter_version, cluster_key, root_id, root_observed_at, detection_id, observed_at"
COLUMN_NAMES = [name.strip() for name in CLUSTER_COLUMNS.split(",")]
SEALED, SEALED_AT = COLUMN_NAMES.index("sealed"), COLUMN_NAMES.index("link_observed_at")


@dataclass(frozen=True)
class Context:
    now: datetime
    as_of: datetime
    version: str
    admin: str | None
    threshold: dict
    fixed: set
    parameters: dict
    inventory: list
    seals: dict
    input_token: str


@dataclass(frozen=True)
class Work:
    groups: dict
    saved: dict
    selected: set


def utc_days(start, end):
    for offset in range((end - start).days):
        yield start + offset * DAY


def source_policy():
    return frozenset(source for source, flag in (("firms", "FIMRA_FIRMS_ENABLED"),
                                                  ("noaa_nodd", "FIMRA_NOAA_NODD_ENABLED"))
                     if os.getenv(flag, "").lower() in {"1", "true"})


def delivery_seal(pass_row, deliveries, sources, as_of):
    """Wait for the configured live streams or the deadline for each missing stream."""
    end = pass_row["pass_end"]
    existing = {(row["source"], row["product"]): row for row in deliveries}
    deadlines = [end]
    for product in PRODUCTS.get(pass_row["satellite"], ()):
        if product.source not in sources or product.feed == "firms_sp":
            continue
        evidence = existing.get((product.source, product.name))
        if evidence and evidence["received_at"] is not None and evidence["received_at"] <= as_of:
            continue
        deadlines.append(evidence["due_at"] if evidence else end + GRACE[product.feed])
    if not any(row["source"] in sources and not row["product"].endswith("_SP") for row in deliveries):
        # A newly predicted orbit can appear before the delivery worker has
        # recorded its expectations. Use at least the calibrated live grace.
        deadlines.append(end + LIVE_GRACE)
    return max(deadlines)


def transaction_settings(db, *, read_only=False):
    db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ" + (", READ ONLY" if read_only else ""))
    db.execute("SET LOCAL TIME ZONE 'UTC'")
    db.execute("SET LOCAL work_mem = '16MB'")
    db.execute("SET LOCAL max_parallel_workers_per_gather = 0")
    db.execute("SELECT set_config('statement_timeout', %s, true)", (statement_timeout,))
    db.execute("SET LOCAL lock_timeout = '2s'")


def context(db, day, version, admin, sources, as_of=None):
    now = db.execute("SELECT transaction_timestamp() AS now").fetchone()["now"]
    as_of = as_of or now
    threshold, fixed = settings(db)
    registered = db.execute("SELECT parameters FROM fire_tracking_parameters WHERE version = %s",
                            (version,)).fetchone()
    if not registered:
        raise ValueError("The requested Fire Map tracking version is missing")
    if admin and not db.execute(
        "SELECT 1 FROM fire_map_admin_versions WHERE source_version = %s AND ready", (admin,)
    ).fetchone():
        raise ValueError("The configured Fire Map admin version is missing or unready")

    start = as_datetime(day)
    inventory = [row for row in db.execute(INVENTORY, (start - MAX_HALO, start + DAY + MAX_HALO))
                 if row["instrument"] == "VIIRS"]
    deliveries = defaultdict(list)
    for row in db.execute("""
        SELECT pass_id, source, product, due_at, received_at
        FROM fire_pass_deliveries WHERE pass_id = ANY(%s)
    """, ([row["id"] for row in inventory],)):
        deliveries[row["pass_id"]].append(row)
    seals = {row["id"]: delivery_seal(row, deliveries[row["id"]], sources, as_of) for row in inventory}

    revisions = db.execute("""
        SELECT day, relation, revision::text FROM fire_map_publish_days
        WHERE day BETWEEN %s AND %s ORDER BY day, relation
    """, (day - DAY, day + DAY)).fetchall()
    admin_revisions = db.execute("""
        SELECT day, assignment_revision::text FROM fire_map_admin_days
        WHERE source_version = %s AND day BETWEEN %s AND %s ORDER BY day
    """, (admin, day - DAY, day + DAY)).fetchall()
    # The adjacent days can contribute members of a pass crossing midnight.
    # Inventory changes can also move a member between an inferred and real pass.
    token = hashlib.sha256(json.dumps(
        ["metric-link-input-v1", version, threshold, fixed, admin, sorted(sources), revisions, admin_revisions,
         [(p["id"], p["pass_start"], p["pass_end"], p["bounds"].hex(), seals[p["id"]] <= as_of)
          for p in inventory]],
        sort_keys=True, default=str,
    ).encode()).hexdigest()
    return Context(now, as_of, version, admin, threshold, set(fixed), registered["parameters"], inventory, seals, token)


def root_key(row):
    return row["root_id"], row["anchor_at"]


def representative_key(row):
    return row["id"], row["observed_at"]


def load_window(db, ctx, start, end):
    groups = defaultdict(list)
    count = 0
    inventory = Inventory(ctx.inventory)
    # A single repeatable-read snapshot supplies visibility for this work unit.
    mark = {"high_id": 2**63 - 1, "in_flight": []}
    for page in observation_pages(db, VIIRS_PAGE, start, end, ctx.now, mark, list(SOURCES),
                                  ctx.threshold, ctx.fixed, ctx.admin, PAGE_SIZE):
        count += len(page)
        if count > MAX_DAY_ROWS:
            raise ValueError("A UTC day exceeded the VIIRS input budget")
        for root, aliases in page:
            row = observation(root, aliases, ctx.fixed, inventory)
            if row["instrument"] == "VIIRS":
                groups[row["pass_key"]].append(row)

    saved = {row["pass_key"]: row["input_window"] for row in db.execute("""
        SELECT DISTINCT pass_key, input_window FROM fire_pass_clusters
        WHERE parameter_version = %s AND input_window && tstzrange(%s, %s, '[)')
    """, (ctx.version, start, end))}
    return groups, saved


def related_passes(db, ctx, groups, saved, selected):
    """Keep moves between a prior pass and its replacement in one commit."""
    by_detection = {key(row): pass_key for pass_key, items in groups.items()
                    for row in items for key in (root_key, representative_key)}
    edges = defaultdict(set)
    for row in db.execute("""
        SELECT c.pass_key, m.root_id, m.root_observed_at, m.detection_id, m.observed_at
        FROM fire_pass_clusters c JOIN fire_cluster_members m USING (parameter_version, cluster_key)
        WHERE c.parameter_version = %s AND c.pass_key = ANY(%s)
    """, (ctx.version, list(saved))):
        previous = row["pass_key"]
        for key in ((row["root_id"], row["root_observed_at"]), (row["detection_id"], row["observed_at"])):
            current = by_detection.get(key)
            if current is not None and current != previous:
                edges[previous].add(current)
                edges[current].add(previous)
    pending = list(selected)
    while pending:
        neighbors = edges[pending.pop()] - selected
        selected.update(neighbors)
        pending.extend(neighbors)


def load_work(db, ctx, day, *, follow_moves=True):
    start = as_datetime(day)
    end = start + DAY
    for halo in (HALO, MAX_HALO):
        left, right = start - halo, end + halo
        groups, saved = load_window(db, ctx, left, right)
        selected = {key for key, items in groups.items() if any(start <= row["anchor_at"] < end for row in items)}
        selected.update(key for key, span in saved.items() if span.lower < end and span.upper >= start)
        if follow_moves:
            related_passes(db, ctx, groups, saved, selected)
        for key in selected:
            times = [row["anchor_at"] for row in groups.get(key, ())]
            if key in saved:
                times.extend((saved[key].lower, saved[key].upper))
            if min(times) < left + PASS_SPAN or max(times) >= right - PASS_SPAN:
                break
        else:
            return Work({key: groups[key] for key in sorted(selected & groups.keys())}, saved, selected)
    raise ValueError("A VIIRS pass correction exceeded the UTC halo budget")


def statistics(values):
    if not values:
        return {"count": 0, "min": None, "max": None, "mean": None}
    return {"count": len(values), "min": min(values), "max": max(values), "mean": math.fsum(values) / len(values)}


def geometry_hex(shape):
    return to_wkb(set_srid(shape, 4326), byte_order=1, include_srid=True, hex=True, output_dimension=2)


def cluster_record(ctx, members, shape, span, sealed):
    # The earliest representative, with the calibration observation key as
    # tie-break, defines the primary area using its canonical admin assignment.
    anchor = min(members, key=lambda row: (row["observed_at"], row["key"]))
    frp = [row["frp_mw"] for row in members if row["frp_mw"] is not None]
    shares = [row["tree_cover_share"] for row in members if row["tree_cover_share"] is not None]
    # The count also holds pixels on recorded forest, whatever their tree cover.
    # It leaves out places that are hot all year.
    tree_cover = dict(statistics(shares), at_or_above_threshold=sum(
        row["recorded_forest"] or row["tree_cover_share"] >= ctx.threshold["tree_cover_threshold"]
        for row in members if row["tree_cover_share"] is not None and not row["steady_heat"]
    ))
    x, y = shape.centroid.coords[0]
    centroid = Point(*inverse(x, y))
    return (
        ctx.version, anchor["key"], anchor["pass_key"],
        anchor["pass_key"] if anchor["pass_method"] == "inventory" else None,
        anchor["pass_method"], anchor["satellite"], span,
        geometry_hex(geographic_union(shape)),
        geometry_hex(centroid),
        len(members), sorted({row["footprint_method"] for row in members if row["footprint_method"]}),
        Jsonb({"VIIRS": dict(statistics(frp), sum_mw=math.fsum(frp) if frp else None)}), Jsonb(tree_cover),
        anchor["fixed_heat"], anchor["state_lgd_code"], anchor["state_name"],
        anchor["district_lgd_code"], anchor["district_name"], sealed,
        anchor["observed_at"], to_wkb(shape, byte_order=1, output_dimension=2),
    )


def results(ctx, groups, group_pass=components):
    for key, items in groups.items():
        times = [item["anchor_at"] for item in items]
        span = Range(min(times), max(times), "[]")
        deadline = ctx.seals.get(key)
        if deadline is None:
            deadline = max(max(item["anchor_at"], item["observed_at"]) for item in items) + LIVE_GRACE
        for members, shape in group_pass(items, ctx.parameters):
            record = cluster_record(ctx, members, shape, span, deadline <= ctx.as_of)
            yield record, [(ctx.version, record[1], *root_key(row), *representative_key(row)) for row in members], deadline


def stored_pass(db, version, pass_key):
    """Read one pass in the same form that results() produces."""
    rows = db.execute(f"""
        SELECT {CLUSTER_COLUMNS}, upper(encode(ST_AsEWKB(footprint, 'NDR'), 'hex')) AS footprint_hex,
               upper(encode(ST_AsEWKB(centroid, 'NDR'), 'hex')) AS centroid_hex
        FROM fire_pass_clusters WHERE parameter_version = %s AND pass_key = ANY(%s)
    """, (version, [pass_key])).fetchall()
    records = {}
    for row in rows:
        row["footprint"], row["centroid"] = row.pop("footprint_hex"), row.pop("centroid_hex")
        records[row["cluster_key"]] = tuple(row.values())
    members = {tuple(row.values()) for row in db.execute(f"""
        SELECT {MEMBER_COLUMNS} FROM fire_cluster_members WHERE parameter_version = %s AND cluster_key = ANY(%s)
    """, (version, list(records)))}
    return records, members


def comparable(record):
    return tuple(value.obj if isinstance(value, Jsonb) else value for value in record)


def save_clusters(db, ctx, work):
    """Replace only the passes whose clusters or members changed."""
    records, membership, changed = [], [], []
    refreshed = set()
    next_seal = None
    count = 0
    for pass_key in sorted(work.selected):
        rows, members = [], []
        if pass_key in work.groups:
            for record, keys, deadline in results(ctx, {pass_key: work.groups[pass_key]}):
                rows.append(record)
                members.extend(keys)
                if deadline > ctx.as_of and (next_seal is None or deadline < next_seal):
                    next_seal = deadline
        count += len(rows)
        if stored_pass(db, ctx.version, pass_key) == ({row[1]: comparable(row) for row in rows}, set(members)):
            refreshed.update(row[SEALED_AT].astimezone(UTC).date() for row in rows if row[SEALED])
            continue
        changed.append(pass_key)
        records.extend(rows)
        membership.extend(members)
    # Delete every changed pass first, because a member can move between them.
    # Archive days hold at most MAX_DAY_ROWS observations, which bounds memory.
    if changed:
        db.execute("DELETE FROM fire_pass_clusters WHERE parameter_version = %s AND pass_key = ANY(%s)",
                   (ctx.version, changed))
    if records:
        with db.cursor().copy(f"COPY fire_pass_clusters ({CLUSTER_COLUMNS}) FROM STDIN") as stream:
            for record in records:
                stream.write_row(record)
        with db.cursor().copy(f"COPY fire_cluster_members ({MEMBER_COLUMNS}) FROM STDIN") as stream:
            for member in membership:
                stream.write_row(member)
    if refreshed:
        # Unchanged clusters need no new links, but their events still get the
        # status check that follows a refresh.
        db.execute("""
            UPDATE fire_link_input_days SET refreshed = pg_current_xact_id()
            WHERE parameter_version = %s AND day = ANY(%s)
        """, (ctx.version, sorted(refreshed)))
    LOGGER.info("Rewrote %s of %s clusters in %s of %s passes", len(records), count, len(changed), len(work.selected))
    return count, next_seal


@contextmanager
def worker_lock(db):
    taken = db.execute("SELECT pg_try_advisory_lock(%s) AS ok", (LOCK,)).fetchone()["ok"]
    try:
        yield taken
    finally:
        if taken:
            db.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))


def process_day(db, day, version, admin, sources, *, as_of=None):
    with worker_lock(db) as locked:
        if not locked:
            return None
        with db.transaction():
            transaction_settings(db)
            ctx = context(db, day, version, admin, sources, as_of)
            state = db.execute("""
                SELECT input_token, next_seal_at FROM fire_cluster_days WHERE (parameter_version, day) = (%s, %s)
            """, (version, day)).fetchone()
            if state and state["input_token"] == ctx.input_token and (
                state["next_seal_at"] is None or state["next_seal_at"] > ctx.as_of
            ):
                return False
            count, next_seal = save_clusters(db, ctx, load_work(db, ctx, day))
            db.execute("""
                INSERT INTO fire_cluster_days VALUES (%s, %s, %s, %s)
                ON CONFLICT (parameter_version, day) DO UPDATE
                  SET input_token = excluded.input_token, next_seal_at = excluded.next_seal_at
            """, (version, day, ctx.input_token, next_seal))
        return count


def connect():
    url = os.getenv("FIMRA_DATABASE_URL")
    if not url:
        raise ValueError("Set the dedicated cluster worker FIMRA_DATABASE_URL")
    return psycopg.connect(url, row_factory=dict_row, autocommit=True, application_name="fimra-pass-clusters",
                           connect_timeout=10)


def watch(version, admin, sources):
    while True:
        try:
            today = datetime.now(UTC).date()
            with connect() as db:
                for day in reversed(list(utc_days(today - 3 * DAY, today + DAY))):
                    count = process_day(db, day, version, admin, sources)
                    if type(count) is int:
                        LOGGER.info("Refreshed UTC day %s (%s clusters)", day, count)
        except psycopg.Error as error:
            LOGGER.error("Cluster database error (%s)", error.sqlstate or type(error).__name__)
        except ValueError as error:
            LOGGER.error("Cluster worker paused (%s)", error)
        time.sleep(LIVE_INTERVAL)


def backfill(db, start, end, version, admin, sources, pause):
    for day in utc_days(start, end):
        count = process_day(db, day, version, admin, sources)
        while count is None:
            time.sleep(pause)
            count = process_day(db, day, version, admin, sources)
        if type(count) is int:
            LOGGER.info("Backfilled UTC day %s (%s clusters)", day, count)
            time.sleep(pause)


def use_backfill_timeout():
    global statement_timeout
    statement_timeout = BACKFILL_STATEMENT_TIMEOUT


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("watch")
    archive = commands.add_parser("backfill")
    archive.add_argument("--from", dest="start", required=True, type=date.fromisoformat)
    archive.add_argument("--to", dest="end", required=True, type=date.fromisoformat)
    archive.add_argument("--pause-seconds", type=float, default=BACKFILL_PAUSE)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    version = os.getenv("FIMRA_FIRE_TRACKING_VERSION") or VERSION
    admin = os.getenv("FIMRA_ADMIN_SOURCE_VERSION") or None
    sources = source_policy()
    try:
        if not os.getenv("FIMRA_DATABASE_URL"):
            raise ValueError("Set the dedicated cluster worker FIMRA_DATABASE_URL")
        if args.mode == "watch":
            watch(version, admin, sources)
        else:
            if args.start >= args.end or args.end > datetime.now(UTC).date() + DAY:
                parser.error("Choose a nonempty UTC archive range through at most the current day")
            if not math.isfinite(args.pause_seconds) or args.pause_seconds < BACKFILL_PAUSE:
                parser.error(f"Allow at least {BACKFILL_PAUSE} seconds between backfill work units")
            use_backfill_timeout()
            with connect() as db:
                backfill(db, args.start, args.end, version, admin, sources, args.pause_seconds)
    except psycopg.Error as error:
        LOGGER.error("Cluster database error (%s)", error.sqlstate or type(error).__name__)
        return 1
    except ValueError as error:
        LOGGER.error("Cluster worker stopped (%s)", error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
