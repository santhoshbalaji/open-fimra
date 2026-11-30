"""Find persistent low-tree-cover sites for human review."""

from footprint_raster import SHARE_METHOD

DETECTOR_VERSION = "fixed-heat-v1"
FIND_SITES = """
    WITH monthly AS (
        SELECT fixed_heat_cell(d.geom) AS cell, date_trunc('month', d.observed_at)::date AS month,
               min(d.observed_at)::date AS first_day, max(d.observed_at)::date AS last_day,
               count(*) AS detections, count(DISTINCT d.observed_at::date) AS days,
               min(e.tree_cover_share) AS min_share, max(e.tree_cover_share) AS max_share
        FROM detections d
        JOIN detection_enrichment e ON (e.detection_id, e.observed_at) = (d.id, d.observed_at)
        WHERE d.observed_at >= %(start)s AND d.observed_at < %(until)s
          AND (e.reference_version, e.share_method_version) = (%(reference)s, %(share_method)s)
          AND e.tree_cover_share <= %(maximum)s
          AND d.source <> 'lsasaf' AND upper(d.instrument) IS DISTINCT FROM 'SEVIRI'
        GROUP BY 1, 2
    ), persistent AS (
        SELECT cell, min(first_day) AS first_day, max(last_day) AS last_day,
               sum(days) AS days, sum(detections) AS detections,
               min(min_share) AS min_share, max(max_share) AS max_share,
               count(*) FILTER (WHERE extract(month FROM month) = ANY(%(off_season)s)) AS off_season,
               jsonb_object_agg(to_char(month, 'YYYY-MM'), days ORDER BY month) AS days_by_month
        FROM monthly
        GROUP BY cell
        HAVING count(*) >= 8 AND max(last_day) - min(first_day) >= 300 AND sum(days) >= 12
           AND count(*) FILTER (WHERE extract(month FROM month) = ANY(%(off_season)s)) >= 3
    ), refreshed AS (
        INSERT INTO fixed_heat_sites AS site (
            grid_x, grid_y, geom, reference_version, share_method_version, detector_version, evidence
        )
        SELECT cell[1], cell[2], ST_Transform(ST_SetSRID(ST_MakePoint(
            (cell[1] + 0.5) * 500, (cell[2] + 0.5) * 500
        ), 6933), 4326), %(reference)s, %(share_method)s, %(detector)s,
        jsonb_build_object(
            'from', %(start)s::date, 'until', %(until)s::date, 'first_day', first_day, 'last_day', last_day,
            'observation_days', days, 'detections', detections, 'observation_days_by_month', days_by_month,
            'off_season_observed_months', off_season, 'off_season_months', %(off_season)s::integer[],
            'max_tree_cover_share', %(maximum)s::double precision,
            'min_observed_share', min_share, 'max_observed_share', max_share
        )
        FROM persistent
        ON CONFLICT (grid_x, grid_y) DO UPDATE SET
            evidence = EXCLUDED.evidence, active = true, reference_version = EXCLUDED.reference_version,
            share_method_version = EXCLUDED.share_method_version, detector_version = EXCLUDED.detector_version,
            review_status = CASE WHEN
                (site.reference_version, site.share_method_version, site.detector_version,
                 site.evidence->'max_tree_cover_share', site.evidence->'off_season_months')
                = (EXCLUDED.reference_version, EXCLUDED.share_method_version, EXCLUDED.detector_version,
                   EXCLUDED.evidence->'max_tree_cover_share', EXCLUDED.evidence->'off_season_months')
                THEN site.review_status ELSE 'pending' END
        RETURNING grid_x, grid_y
    )
    UPDATE fixed_heat_sites s SET active = false
    WHERE s.active AND NOT EXISTS (
        SELECT FROM refreshed r WHERE (r.grid_x, r.grid_y) = (s.grid_x, s.grid_y)
    )
"""


def find_sites(conn, version, start, until, off_season, maximum):
    with conn.transaction():
        if conn.execute("""
            SELECT NOT complete OR EXISTS (
                SELECT FROM detection_enrichment e
                JOIN detections d ON (d.id, d.observed_at) = (e.detection_id, e.observed_at)
                WHERE d.observed_at >= %s AND d.observed_at < %s
                  AND d.source <> 'lsasaf' AND upper(d.instrument) IS DISTINCT FROM 'SEVIRI'
                  AND (e.reference_version, e.share_method_version) IS DISTINCT FROM (%s, %s)
            ) AS pending FROM detection_enrichment_bootstrap
        """, (start, until, version, SHARE_METHOD)).fetchone()["pending"]:
            raise ValueError("Fixed-heat detections need enrichment. Run footprints and shares first.")
        conn.execute(FIND_SITES, {"start": start, "until": until, "reference": version,
                                 "share_method": SHARE_METHOD, "maximum": maximum,
                                 "off_season": sorted(set(off_season)), "detector": DETECTOR_VERSION})
        return conn.execute("SELECT count(*) FROM fixed_heat_sites WHERE active").fetchone()["count"]
