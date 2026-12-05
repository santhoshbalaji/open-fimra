"""Generate linked synthetic groups and time committed event batches."""

import argparse
import hashlib
import time
from datetime import UTC, datetime, timedelta

from shapely import unary_union

from fire_clusters import VERSION, use_backfill_timeout
from fire_events import VIIRS_SATELLITES, connect, process_batch
from fire_links import parameters_for, save_groups
from fire_pass_evidence import PRODUCTS
from fire_pass_inventory import UPSERT_PASS, save_elements
from orbit_elements import BY_NAME, element_confidence, parse_element
from orbit_prediction import INDIA, MODEL, orbits, regional_pass, regional_swath_slices

FIXTURE = "event-benchmark-v2"
START = datetime(2023, 1, 1, tzinfo=UTC)
END = START + timedelta(days=14)
AS_OF = datetime(2023, 3, 1, tzinfo=UTC)


def seed_passes(db, pixels_per_granule):
    satellites = [BY_NAME[name] for name in VIIRS_SATELLITES]
    # Three synthetic sun-synchronous tracks with an epoch in the middle
    # of the fixture's observation and status windows.
    elements = [parse_element({
        "OBJECT_ID": "2022-001A", "EPOCH": (START + timedelta(days=7)).isoformat(),
        "MEAN_MOTION": 14.1955, "ECCENTRICITY": 0.00015, "INCLINATION": 98.73,
        "RA_OF_ASC_NODE": 268.0 - i * 2.0, "ARG_OF_PERICENTER": 117.0, "MEAN_ANOMALY": 243.0 + i * 18.0,
        "EPHEMERIS_TYPE": 0, "CLASSIFICATION_TYPE": "U", "NORAD_CAT_ID": satellite.norad_id,
        "ELEMENT_SET_NO": 1, "REV_AT_EPOCH": 1000, "BSTAR": 3.3e-5, "MEAN_MOTION_DOT": 2.6e-7,
        "MEAN_MOTION_DDOT": 0,
    }) for i, satellite in enumerate(satellites)]
    save_elements(db, elements, "celestrak-archive")
    db.execute("""
        CREATE TEMP TABLE benchmark_granules (
            key text, satellite text, nrt text, standard text, direct text,
            sensing_start timestamptz, sensing_end timestamptz, footprint geometry(Geometry, 4326)
        ) ON COMMIT DROP
    """)
    passes = []
    with db.cursor().copy("""
        COPY benchmark_granules (key, satellite, nrt, standard, direct, sensing_start, sensing_end, footprint)
        FROM STDIN
    """) as stream:
        for element in elements:
            products = PRODUCTS[element.satellite.name]
            direct = products[2].name if len(products) == 3 else None
            for orbit in orbits([element], START, END):
                if (predicted := regional_pass(orbit)) is None:
                    continue
                sat = element.satellite
                passes.append((orbit.id, sat.norad_id, sat.name, sat.instrument, orbit.number, orbit.node,
                               predicted.start, predicted.end, *predicted.bounds, element.epoch, element.digest,
                               predicted.age.total_seconds() / 3600, element_confidence(predicted.age), MODEL))
                strips = list(regional_swath_slices(orbit, predicted.start, predicted.end))
                for offset in range(0, len(strips), 4):
                    samples = strips[offset:offset + 4]
                    area = INDIA.intersection(unary_union([strip for _, _, strip in samples]))
                    if area.area:
                        stream.write_row((f"{orbit.id}-{offset // 4}", element.satellite.name, products[0].name,
                                          products[1].name, direct, samples[0][0], samples[-1][1],
                                          "SRID=4326;" + area.wkt))
    with db.cursor() as cursor:
        cursor.executemany(UPSERT_PASS, passes)

    db.execute("""
        INSERT INTO fire_granule_receipts
            (source, product, object_key, sensing_start, sensing_end, footprint, has_fire, received_at)
        SELECT 'noaa_nodd', direct, key, sensing_start, sensing_end, ST_CollectionExtract(footprint, 3),
               mod(extract(epoch FROM sensing_start)::bigint, 4) = 0, sensing_end + INTERVAL '45 minutes'
        FROM benchmark_granules WHERE direct IS NOT NULL
    """)
    db.execute("""
        INSERT INTO ingest_runs (source, product, kind, installation_poll, window_start, window_end,
                                 status, started_at, finished_at, fetched_at, coverage_key)
        SELECT 'firms', product, kind, kind = 'poll', start_at, end_at, 'succeeded', received, received, received,
               sha256(ST_AsEWKB(ST_Normalize(ST_GeomFromWKB(%s, 4326))))
        FROM (
            SELECT DISTINCT nrt AS product, 'poll' AS kind, slot - INTERVAL '24 hours' AS start_at,
                            slot AS end_at, slot + INTERVAL '10 minutes' AS received
            FROM benchmark_granules
            CROSS JOIN generate_series(%s::timestamptz, %s::timestamptz, INTERVAL '1 hour') AS slot
            UNION ALL
            SELECT DISTINCT standard, 'backfill', %s, %s, %s FROM benchmark_granules
        ) runs
        ORDER BY product, end_at
    """, (INDIA.wkb, START, END + timedelta(days=1), START, END, AS_OF))

    # Background pixels load the same detection partitions and enrichment join
    # as the group members. Sample some pixels at event locations as well.
    db.execute("""
        WITH background AS (
            SELECT g.*, p.path[1]::text AS pixel, p.geom
            FROM benchmark_granules g
            CROSS JOIN LATERAL ST_Dump(ST_GeneratePoints(ST_CollectionExtract(footprint, 3), %s, 1)) p
        ), at_events AS (
            SELECT g.*, 'event-' || c.i AS pixel, point.geom
            FROM benchmark_clusters c
            CROSS JOIN LATERAL (
                SELECT ST_SetSRID(ST_MakePoint(longitude + 0.0015, latitude + 0.0015), 4326) AS geom
            ) point
            CROSS JOIN LATERAL (
                SELECT * FROM benchmark_granules
                WHERE sensing_start > c.observed_at + INTERVAL '6 hours' AND ST_Intersects(footprint, point.geom)
                ORDER BY sensing_start, key LIMIT 1
            ) g
            WHERE mod(c.i, 16) = 1 AND c.pass_key = 'fixture-pass-' || c.i || '-1'
        ), pixels AS (
            SELECT * FROM background
            UNION ALL SELECT * FROM at_events
        )
        INSERT INTO detections (source, product, satellite, instrument, source_key, observed_at, ingested_at, geom, raw)
        SELECT CASE WHEN direct IS NULL THEN 'firms' ELSE 'noaa_nodd' END,
               coalesce(direct, standard), satellite, 'VIIRS', 'fixture-' || key || '-' || pixel,
               sensing_start, sensing_end + INTERVAL '45 minutes', geom,
               jsonb_build_object('object_key', key, 'granule_start', sensing_start, 'granule_end', sensing_end)
        FROM pixels ORDER BY key, pixel
    """, (pixels_per_granule,))
    db.execute("""
        INSERT INTO detection_enrichment (detection_id, observed_at, generated_footprint, footprint_method,
                                          footprint_version)
        SELECT id, observed_at, ST_Multi(ST_Expand(geom, 0.002)), 'fixture', 'fixture'
        FROM detections
        WHERE observed_at >= %s AND observed_at < %s AND workspace_id IS NULL AND ingested_at <= %s
        ON CONFLICT (detection_id, observed_at) DO UPDATE SET
            generated_footprint = excluded.generated_footprint, footprint_method = excluded.footprint_method,
            footprint_version = excluded.footprint_version
    """, (START, END, AS_OF))


def seed(db, groups, *, realistic):
    with db.transaction():
        db.execute("SET LOCAL TIME ZONE 'UTC'")
        db.execute("""
            INSERT INTO fire_tracking_parameters (version, parameters)
            SELECT %s, parameters FROM fire_tracking_parameters WHERE version = %s
        """, (FIXTURE, VERSION))
        db.execute("SELECT ensure_detection_partition('2023-01-01')")
        # Spread nearby group numbers across both axes so a full queue batch
        # reaches the whole envelope. Keep each group's passes close together.
        db.execute("""
            CREATE TEMP TABLE benchmark_clusters AS
            SELECT i, md5(i::text) || md5(i::text) AS key,
                   md5(i || ':' || pass) || md5(i || ':' || pass) AS cluster_key,
                   'fixture-pass-' || i || '-' || pass AS pass_key,
                   TIMESTAMPTZ '2023-01-01 08:00+00' + mod(i, 8) * INTERVAL '1 day'
                       + pass * INTERVAL '3 hours' AS observed_at,
                   CASE WHEN spread THEN 66.1 + mod(i::bigint * 618033, 1000000) * 0.0000338
                        ELSE 73.0 + mod(i, 700) * 0.02 END + pass * 0.001 AS longitude,
                   CASE WHEN spread THEN 5.1 + mod(i::bigint * 414213, 1000000) * 0.0000338
                        ELSE 18.0 + mod(i / 700, 500) * 0.02 END AS latitude
            FROM generate_series(1, %s) i
            CROSS JOIN (SELECT %s::boolean AS spread) shape
            CROSS JOIN LATERAL generate_series(1, CASE WHEN mod(i, 20) = 0 THEN 3
                                                       WHEN mod(i, 20) < 6 THEN 2 ELSE 1 END) pass
        """, (groups, realistic))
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
                                        geom, frp_mw, scan_m, track_m, day_night, ingested_at)
                SELECT 'firms', 'VIIRS_NOAA20_NRT', 'N20', 'VIIRS', cluster_key, observed_at,
                       ST_SetSRID(ST_MakePoint(longitude + 0.0015, latitude + 0.0015), 4326), mod(i, 40) + 1,
                       375, 375, 'D', observed_at + INTERVAL '1 hour'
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
        seed_passes(db, 384 if realistic else 48)
        # Keep the revision token in event watermarks fixed across databases.
        db.execute("""
            UPDATE fire_link_input_days SET revision = '1'::xid8 WHERE parameter_version = %s
        """, (FIXTURE,))
        db.execute("""
            INSERT INTO fire_link_days
            SELECT parameter_version, day, revision, false, 'fixture'
            FROM fire_link_input_days WHERE parameter_version = %s
        """, (FIXTURE,))
    for table in ("detections", "detection_enrichment", "fire_passes", "fire_orbit_elements", "fire_granule_receipts",
                  "ingest_runs", "fire_pass_clusters", "fire_cluster_members", "fire_provisional_cluster_links",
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


def report_evidence(db, groups):
    counts = db.execute("""
        SELECT count(*) AS passes,
               count(*) FILTER (WHERE jsonb_array_length(pass->'receipts') > 0) AS with_receipts
        FROM fire_event_revisions
        CROSS JOIN LATERAL jsonb_array_elements(input_watermark->'delivery_passes') pass
        WHERE revision = 1
    """).fetchone()
    print(f"{counts['passes'] / groups:.1f} expected passes per group in the watermark, "
          f"{counts['with_receipts']:,} passes with receipts")
    if not counts["with_receipts"]:
        raise ValueError("The benchmark did not exercise pass evidence")


def report_fixture(db):
    counts = db.execute("""
        SELECT count(*) AS detections, count(e.generated_footprint) AS footprints
        FROM detections d
        LEFT JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (d.id, d.observed_at)
        WHERE d.observed_at >= %s AND d.observed_at < %s AND d.workspace_id IS NULL
    """, (START, END)).fetchone()
    print(f"{counts['detections']:,} detections ({counts['detections'] / (END - START).days:,.0f}/day), "
          f"{counts['footprints']:,} enriched footprints", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--groups", type=int, default=2048)
    parser.add_argument("--shape", choices=("realistic", "clustered"), default="realistic",
                        help="use India-wide fire-season density or the original clustered fixture")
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
        seed(db, args.groups, realistic=args.shape == "realistic")
        report_fixture(db)
        parameters = parameters_for(db, FIXTURE)
        start = time.perf_counter()
        revisions, batches = drain(db, parameters)
        elapsed = time.perf_counter() - start
        if revisions != args.groups:
            raise ValueError(f"Expected {args.groups} initial revisions, got {revisions}")
        print(f"{args.groups} groups in {batches} batches, {elapsed:.2f}s, {args.groups * 60 / elapsed:,.0f} groups/min")
        report_evidence(db, args.groups)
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
