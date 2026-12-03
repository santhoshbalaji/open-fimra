"""Cache private administrative lookups for the anchors of public hotspots."""

from datetime import timedelta

from publication_rows import SOURCES, as_datetime


def admin_available(db, version):
    if not version:
        return False
    available = db.execute("""
        SELECT CASE WHEN has_schema_privilege(to_regnamespace('ref_admin'), 'USAGE')
                    THEN to_regprocedure('ref_admin.has_version(text)') IS NOT NULL
                         AND to_regclass('public.fire_map_admin_versions') IS NOT NULL
                    ELSE false END AS available
    """).fetchone()["available"]
    return available and db.execute("SELECT ref_admin.has_version(%s) AS present", (version,)).fetchone()["present"]


def admin_archive_version(db, version, previous_version):
    if not admin_available(db, version):
        return None
    row = db.execute("SELECT ready FROM fire_map_admin_versions WHERE source_version = %s", (version,)).fetchone()
    if (not row or not row["ready"]
            or (version != previous_version and db.execute(NEXT_DAY, (version,)).fetchone() is not None)):
        raise ValueError(f"Administrative assignment is still preparing archive version {version}")
    return version


START_VERSION = """
    WITH added AS (
        INSERT INTO fire_map_admin_versions (source_version) VALUES (%s)
        ON CONFLICT DO NOTHING RETURNING source_version
    )
    -- Existing rows can precede the migration that started tracking revisions.
    INSERT INTO fire_map_admin_days (source_version, day)
    SELECT added.source_version, days.day::date
    FROM added
    CROSS JOIN LATERAL generate_series(
        ((SELECT min(observed_at) FROM detections) AT TIME ZONE 'UTC')::date::timestamp,
        ((SELECT max(observed_at) FROM detections) AT TIME ZONE 'UTC')::date::timestamp,
        interval '1 day'
    ) days(day)
"""

NEXT_DAY = """
    WITH inputs AS (
        SELECT day, array_agg(relation || ':' || revision::text ORDER BY relation) AS revisions
        FROM fire_map_publish_days
        WHERE relation IN ('detections', 'detection_links')
        GROUP BY day
    ), assigned AS (
        SELECT day, input_revisions FROM fire_map_admin_days WHERE source_version = %s
    )
    SELECT day, COALESCE(inputs.revisions, '{}'::text[]) AS revisions
    FROM inputs FULL JOIN assigned USING (day)
    WHERE assigned.input_revisions IS DISTINCT FROM COALESCE(inputs.revisions, '{}'::text[])
    ORDER BY day DESC LIMIT 1
"""

ASSIGN_DAY = """
    WITH anchors AS MATERIALIZED (
        SELECT d.id, d.observed_at, d.geom,
               row_number() OVER (ORDER BY d.id, d.observed_at) AS ordinal
        FROM detections d
        WHERE d.observed_at >= %(start)s AND d.observed_at < %(end)s
          AND d.workspace_id IS NULL AND d.source = ANY(%(sources)s)
          AND NOT EXISTS (SELECT FROM detection_links l
                          WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at)
                            AND l.observed_at >= %(start)s AND l.observed_at < %(end)s)
          AND NOT EXISTS (SELECT FROM fire_map_admin_assignments a
                          WHERE (a.detection_id, a.observed_at, a.source_version) = (d.id, d.observed_at, %(version)s)
                            AND a.observed_at >= %(start)s AND a.observed_at < %(end)s)
    ), coordinates AS (
        SELECT array_agg(ST_X(geom) ORDER BY ordinal) AS longitudes,
               array_agg(ST_Y(geom) ORDER BY ordinal) AS latitudes
        FROM anchors
    )
    INSERT INTO fire_map_admin_assignments (
        detection_id, observed_at, source_version, state_lgd_code, state_name, district_lgd_code, district_name
    )
    SELECT a.id, a.observed_at, %(version)s, p.state_lgd_code, p.state_name, p.district_lgd_code, p.district_name
    FROM coordinates c
    CROSS JOIN LATERAL ref_admin.assign_point(%(version)s, c.longitudes, c.latitudes) p
    JOIN anchors a USING (ordinal)
"""


def assign_admin_day(db, version):
    # The enrichment job lock serializes writers. Input revisions and anchors
    # come from the same snapshot, so later commits leave the day pending.
    with db.transaction():
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        db.execute("SET LOCAL jit = off")
        status = db.execute("SELECT ready FROM fire_map_admin_versions WHERE source_version = %s", (version,)).fetchone()
        if status is None:
            db.execute(START_VERSION, (version,))
        work = db.execute(NEXT_DAY, (version,)).fetchone()
        if work is None:
            if not status or not status["ready"]:
                db.execute("UPDATE fire_map_admin_versions SET ready = true WHERE source_version = %s", (version,))
            return None

        start = as_datetime(work["day"])
        count = db.execute(ASSIGN_DAY, {
            "start": start, "end": start + timedelta(days=1), "version": version, "sources": list(SOURCES),
        }).rowcount
        db.execute("""
            INSERT INTO fire_map_admin_days AS current (source_version, day, input_revisions, assignment_revision)
            VALUES (%s, %s, %s, CASE WHEN %s THEN pg_current_xact_id() END)
            ON CONFLICT (source_version, day) DO UPDATE SET input_revisions = excluded.input_revisions,
                assignment_revision = COALESCE(excluded.assignment_revision, current.assignment_revision)
        """, (version, work["day"], work["revisions"], count > 0))
        return count
