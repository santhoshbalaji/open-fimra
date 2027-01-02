-- $1 an ingest run, or $2 and $3 the IDs and times of single records.
WITH picked AS (
    SELECT d.id, d.observed_at, d.geom, d.workspace_id, d.source FROM detections d WHERE d.ingest_run_id = $1
    UNION ALL
    SELECT d.id, d.observed_at, d.geom, d.workspace_id, d.source
    FROM unnest($2::bigint[], $3::timestamptz[]) k(id, observed_at)
    JOIN detections d ON (d.id, d.observed_at) = (k.id, k.observed_at)
),
batch AS MATERIALIZED (
    SELECT d.* FROM picked d
    WHERE NOT EXISTS (
          SELECT FROM detection_links l WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at))
),
matched AS (
    INSERT INTO detection_matches (workspace_id, detection_id, observed_at, forest_class,
                                   forest_distance_m, forest_feature_id, unit_paths, hierarchy,
                                   hierarchy_unit_paths, triage_reason, layer_version_ids, matched_at,
                                   beat_paths, boundary_snapshot)
    SELECT m.workspace_id, m.detection_id, m.observed_at, m.forest_class,
           m.forest_distance_m, m.forest_feature_id, m.unit_paths, m.hierarchy,
           m.hierarchy_unit_paths, m.triage_reason, m.layer_version_ids, clock_timestamp(),
           m.beat_paths, m.boundary_snapshot
    FROM batch d
    JOIN workspaces w ON (d.workspace_id IS NULL OR w.id = d.workspace_id)
                      AND workspace_matching_enabled(w.settings)
    CROSS JOIN LATERAL classify_detection(w.id, d.id, d.observed_at, d.geom) m
    ON CONFLICT DO NOTHING
    RETURNING detection_matches AS match
),
routes AS MATERIALIZED (
    SELECT match, route.*,
           CASE WHEN d.source IN ('firms', 'noaa_nodd') THEN
               lsasaf_confirm(match, d.geom, route.queue, route.hierarchy_id, route.unit_path)
           END AS existing_alert
    FROM matched CROSS JOIN LATERAL alert_route(match) route
    JOIN batch d ON (d.id,d.observed_at) = ((match).detection_id,(match).observed_at)
),
routed AS (
    -- The alert insert trigger opens its workflow in this transaction.
    INSERT INTO alerts (workspace_id, detection_id, observed_at, hierarchy, queue, hierarchy_id, unit_path,
                        hierarchy_unit_paths, unit_paths, forest_class, triage_reason, layer_version_ids, boundary_snapshot)
    SELECT (match).workspace_id, (match).detection_id, (match).observed_at, (match).hierarchy, queue, hierarchy_id, unit_path,
           (match).hierarchy_unit_paths, (match).unit_paths, (match).forest_class, (match).triage_reason,
           (match).layer_version_ids, (match).boundary_snapshot
    FROM routes WHERE existing_alert IS NULL
    ON CONFLICT DO NOTHING
)
SELECT count(*)::integer FROM matched;
