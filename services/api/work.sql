-- The map panel: the window's hotspots, the open cases by work list, and the
-- same for each unit one level down. This follows hotspots.sql. The case
-- lists (alerts.sql) sort cases into lists with the same alert_work_bucket.
, workspace AS (
    SELECT w.id, w.new_cases_to, w.outside_pictures FROM workspaces w
    WHERE w.slug = $2 AND EXISTS (SELECT FROM grants)
), main_hierarchy AS (
    SELECT h.id FROM hierarchies h JOIN workspace w ON h.workspace_id = w.id
    ORDER BY (h.kind = 'territorial') DESC,
             (SELECT max(l.depth) FROM hierarchy_levels l WHERE l.hierarchy_id = h.id) DESC NULLS LAST, h.slug
    LIMIT 1
), here AS (
    SELECT u.hierarchy_id, u.path, u.name, u.depth, l.labels->>'en' AS level,
           CASE WHEN u.geom IS NOT NULL THEN jsonb_build_array(ST_XMin(u.geom), ST_YMin(u.geom), ST_XMax(u.geom), ST_YMax(u.geom)) END AS bounds
    FROM units u JOIN hierarchies h ON h.id = u.hierarchy_id JOIN workspace w ON w.id = h.workspace_id
    JOIN hierarchy_levels l ON (l.hierarchy_id, l.depth) = (u.hierarchy_id, u.depth)
    WHERE u.current_path = $5::ltree
    ORDER BY h.kind = 'territorial' DESC, h.slug LIMIT 1
), below AS (
    SELECT u.path, u.name, l.labels->>'en' AS level
    FROM units u JOIN hierarchy_levels l ON (l.hierarchy_id, l.depth) = (u.hierarchy_id, u.depth)
    WHERE u.valid_to IS NULL AND CASE WHEN $5::ltree IS NULL
        THEN u.hierarchy_id = (SELECT id FROM main_hierarchy) AND u.depth = 1
        ELSE (u.hierarchy_id, subpath(u.path, 0, -1)) = (SELECT hierarchy_id, path FROM here) AND nlevel(u.path) > 1 END
), cases AS MATERIALIZED (
    SELECT a.id, a.unit_paths, a.observed_at, a.queue, i.current_step, s.report_pending,
           CASE WHEN d.source <> 'lsasaf' THEN ST_X(d.geom) END AS longitude,
           CASE WHEN d.source <> 'lsasaf' THEN ST_Y(d.geom) END AS latitude,
           alert_due_at(i.template_id, i.current_step, i.entered_at) AS due_at,
           COALESCE(fire.is_large, false) AS large
    FROM alerts a JOIN workflow_instances i ON i.alert_id = a.id
    JOIN workflow_steps s ON (s.template_id, s.slug) = (i.template_id, i.current_step)
    JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
    LEFT JOIN incident_members m ON m.alert_id = a.id
    LEFT JOIN incidents fire ON fire.id = m.incident_id
    WHERE NOT s.terminal AND a.observed_at <= now()
      AND ($5::ltree IS NULL OR a.unit_paths <@ $5)
      AND (NOT $7 OR fire.is_large)
      AND EXISTS (SELECT FROM grants g WHERE g.workspace_id = a.workspace_id
          AND alert_path_visible(a.queue, a.hierarchy_unit_paths, g.can_review, g.hierarchy_id, g.unit_path, g.depth))
), open_cases AS MATERIALIZED (
    SELECT c.*, c.due_at < now() AS late,
           alert_work_bucket(c.queue, c.current_step, false, c.report_pending, c.due_at, takes_new_cases($1, $2)) AS bucket
    FROM cases c
), counted AS MATERIALIZED (
    SELECT * FROM hotspots WHERE forest_class <> 'fixed_heat_source'
)
SELECT EXISTS (SELECT FROM grants), jsonb_build_object(
    'unit', (SELECT jsonb_build_object('path', path::text, 'name', name, 'level', level, 'bounds', bounds) FROM here),
    'trail', COALESCE((SELECT jsonb_agg(jsonb_build_object('path', u.path::text, 'name', u.name) ORDER BY u.depth)
        FROM units u JOIN here ON u.hierarchy_id = here.hierarchy_id AND u.valid_to IS NULL
        WHERE u.path @> here.path AND u.path <> here.path AND u.depth > 0), '[]'),
    'hotspots', (SELECT count(*) FROM counted),
    'steady', (SELECT count(*) FROM hotspots WHERE forest_class = 'fixed_heat_source'),
    'lastSeen', (SELECT max(observed_at) FROM hotspots),
    'largeFires', (SELECT count(DISTINCT incident_id) FROM hotspots WHERE large),
    'open', (SELECT count(*) FROM open_cases),
    'late', (SELECT count(*) FROM open_cases WHERE late),
    'buckets', (SELECT jsonb_build_object(
        'due_now', count(*) FILTER (WHERE bucket = 'due_now'),
        'due_now_late', count(*) FILTER (WHERE bucket = 'due_now' AND late),
        'needs_unit', count(*) FILTER (WHERE bucket = 'needs_unit'),
        'waiting_report', count(*) FILTER (WHERE bucket = 'waiting_report'),
        'waiting_review', count(*) FILTER (WHERE bucket = 'waiting_review')) FROM open_cases),
    'units', COALESCE((SELECT jsonb_agg(jsonb_build_object('path', b.path::text, 'name', b.name, 'level', b.level,
            'open', (SELECT count(*) FROM open_cases c WHERE c.unit_paths <@ b.path),
            'late', (SELECT count(*) FROM open_cases c WHERE c.late AND c.unit_paths <@ b.path),
            'large', (SELECT count(*) FROM open_cases c WHERE c.large AND c.unit_paths <@ b.path),
            'hotspots', (SELECT count(*) FROM counted h WHERE h.unit_paths <@ b.path OR h.routed_paths <@ b.path))
        ORDER BY b.name, b.path) FROM below b), '[]'),
    'cases', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id::text, 'longitude', longitude, 'latitude', latitude,
            'observedAt', observed_at, 'dueAt', due_at, 'late', late, 'bucket', bucket, 'large', large)
        ORDER BY due_at NULLS LAST, id) FROM open_cases), '[]'),
    'since', (SELECT min(m.observed_at) FROM detection_matches m JOIN workspace w ON w.id = m.workspace_id),
    'newCasesTo', (SELECT new_cases_to FROM workspace),
    'outsidePictures', (SELECT outside_pictures FROM workspace))
