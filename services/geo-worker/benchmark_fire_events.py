"""Generate linked synthetic groups and time committed event batches."""

import argparse
import hashlib
import time
from datetime import UTC, datetime

from fire_clusters import VERSION, use_backfill_timeout
from fire_events import connect, process_batch
from fire_links import parameters_for, save_groups

FIXTURE = "event-benchmark-v1"
AS_OF = datetime(2023, 3, 1, tzinfo=UTC)


def seed(db, groups):
    with db.transaction():
        db.execute("SET LOCAL TIME ZONE 'UTC'")
        db.execute("""
            INSERT INTO fire_tracking_parameters (version, parameters)
            SELECT %s, parameters FROM fire_tracking_parameters WHERE version = %s
        """, (FIXTURE, VERSION))
        db.execute("SELECT ensure_detection_partition('2023-01-01')")
        db.execute("""
            CREATE TEMP TABLE benchmark_clusters AS
            SELECT i, md5(i::text) || md5(i::text) AS key,
                   md5(i || ':' || pass) || md5(i || ':' || pass) AS cluster_key,
                   'fixture-pass-' || i || '-' || pass AS pass_key,
                   TIMESTAMPTZ '2023-01-01 08:00+00' + mod(i, 8) * INTERVAL '1 day'
                       + pass * INTERVAL '3 hours' AS observed_at,
                   73.0 + mod(i, 700) * 0.02 + pass * 0.001 AS longitude,
                   18.0 + mod(i / 700, 500) * 0.02 AS latitude
            FROM generate_series(1, %s) i
            CROSS JOIN LATERAL generate_series(1, CASE WHEN mod(i, 20) = 0 THEN 3
                                                       WHEN mod(i, 20) < 6 THEN 2 ELSE 1 END) pass
        """, (groups,))
        db.execute("""
            INSERT INTO fire_pass_clusters (parameter_version, cluster_key, pass_key, pass_method, satellite,
                input_window, footprint, centroid, viirs_count, footprint_methods, frp_by_sensor, tree_cover,
                fixed_heat, sealed, link_observed_at, link_footprint)
            SELECT %s, cluster_key, pass_key, 'time', 'NOAA-20', tstzrange(observed_at, observed_at, '[]'),
                   ST_Multi(ST_MakeEnvelope(longitude, latitude, longitude + 0.003, latitude + 0.003, 4326)),
                   ST_SetSRID(ST_MakePoint(longitude + 0.0015, latitude + 0.0015), 4326),
                   1, ARRAY['fixture'], '{}', '{"count": 1, "at_or_above_threshold": 1}', false, true,
                   observed_at, ST_AsBinary(ST_MakeEnvelope(i, 0, i + 300, 300))
            FROM benchmark_clusters
        """, (FIXTURE,))
        db.execute("""
            WITH pixels AS (
                INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at,
                                        geom, frp_mw, scan_m, track_m, day_night)
                SELECT 'firms', 'VIIRS_NOAA20_NRT', 'N20', 'VIIRS', cluster_key, observed_at,
                       ST_SetSRID(ST_MakePoint(longitude + 0.0015, latitude + 0.0015), 4326), mod(i, 40) + 1,
                       375, 375, 'D'
                FROM benchmark_clusters ORDER BY cluster_key
                RETURNING id, source_key, observed_at
            )
            INSERT INTO fire_cluster_members
            SELECT %s, source_key, id, observed_at, id, observed_at FROM pixels
        """, (FIXTURE,))
        db.execute("""
            INSERT INTO fire_provisional_cluster_links
            SELECT %s, observed_at::date, cluster_key, pass_key, observed_at, key, NULL, 'new',
                   ARRAY[]::text[], 1, 1, false, i, 0, i + 300, 300
            FROM benchmark_clusters
        """, (FIXTURE,))
        db.execute("""
            INSERT INTO fire_provisional_groups
            SELECT %s, key, min(observed_at), max(observed_at), count(*), count(*), count(*), 425,
                   false, CASE WHEN count(*) = 1 THEN 'sighting' ELSE 'tracked' END, true
            FROM benchmark_clusters GROUP BY key
        """, (FIXTURE,))
        # Keep the revision token in event watermarks fixed across databases.
        db.execute("""
            UPDATE fire_link_input_days SET revision = '1'::xid8 WHERE parameter_version = %s
        """, (FIXTURE,))
        db.execute("""
            INSERT INTO fire_link_days
            SELECT parameter_version, day, revision, false, 'fixture'
            FROM fire_link_input_days WHERE parameter_version = %s
        """, (FIXTURE,))
    for table in ("detections", "fire_pass_clusters", "fire_cluster_members", "fire_provisional_cluster_links",
                  "fire_provisional_groups", "fire_event_dirty_groups"):
        db.execute(f"ANALYZE {table}")


def drain(db, parameters):
    revisions = batches = 0
    while (result := process_batch(db, FIXTURE, parameters, as_of=AS_OF)) is not False:
        if result is None:
            raise ValueError("The event worker lock is busy")
        revisions += result
        batches += 1
    return revisions, batches


def correct_links(db, *, merge):
    keys = [row["key"] for row in db.execute("SELECT DISTINCT key FROM benchmark_clusters WHERE i IN (1, 9) ORDER BY key")]
    with db.transaction():
        db.execute("""
            UPDATE fire_provisional_cluster_links l
            SET group_key = CASE WHEN %s THEN %s ELSE b.key END
            FROM benchmark_clusters b
            WHERE l.parameter_version = %s AND l.cluster_key = b.cluster_key AND b.key = ANY(%s)
        """, (merge, keys[0], FIXTURE, keys))
        save_groups(db, FIXTURE, keys, parameters_for(db, FIXTURE))


def checksum(db):
    queries = [
        "SELECT * FROM fire_events ORDER BY event_id",
        """SELECT event_id, revision, sequence, summary, footprint_key, changed_fields, reason, input_watermark
           FROM fire_event_revisions ORDER BY sequence""",
        "SELECT * FROM fire_event_footprints ORDER BY footprint_key",
        "SELECT * FROM fire_event_products ORDER BY event_id, revision",
        "SELECT * FROM fire_event_pass_metrics ORDER BY event_id, revision, pass_key",
        "SELECT * FROM fire_event_members ORDER BY parameter_version, root_id, root_at",
        "SELECT * FROM fire_event_clusters ORDER BY parameter_version, cluster_key",
        "SELECT * FROM fire_event_lineage ORDER BY 1, 2, 4, 5, 7",
        "SELECT * FROM fire_event_meteosat_members ORDER BY 1, 2, 3",
    ]
    digest = hashlib.sha256()
    for query in queries:
        digest.update(query.encode())
        with db.cursor().copy(f"COPY ({query}) TO STDOUT") as stream:
            for row in stream:
                digest.update(row)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--groups", type=int, default=2048)
    parser.add_argument("--expect", help="ledger SHA-256 from the same fixture on the baseline")
    args = parser.parse_args()
    if args.groups < 10:
        parser.error("Use at least 10 groups")
    use_backfill_timeout()
    with connect() as db:
        db.execute("SET TIME ZONE 'UTC'")
        if db.execute("""
            SELECT EXISTS (SELECT FROM fire_events) OR
                   EXISTS (SELECT FROM fire_tracking_parameters WHERE version = %s) AS used
        """, (FIXTURE,)).fetchone()["used"]:
            raise ValueError("Use a fresh worktree database")
        seed(db, args.groups)
        parameters = parameters_for(db, FIXTURE)
        start = time.perf_counter()
        revisions, batches = drain(db, parameters)
        elapsed = time.perf_counter() - start
        if revisions != args.groups:
            raise ValueError(f"Expected {args.groups} initial revisions, got {revisions}")
        print(f"{args.groups} groups in {batches} batches, {elapsed:.2f}s, {args.groups * 60 / elapsed:,.0f} groups/min")
        for merge in (True, False):
            correct_links(db, merge=merge)
            revisions, _ = drain(db, parameters)
            if revisions != 2:
                raise ValueError(f"Expected 2 correction revisions, got {revisions}")
        result = checksum(db)
        print(f"Ledger SHA-256 {result}")
        if args.expect and result != args.expect:
            raise ValueError("Ledger differs from the baseline")


if __name__ == "__main__":
    main()
