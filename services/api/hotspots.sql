-- The hotspots a caller may see in a window. The map's detection tiles
-- (tiles.sql) and the map panel's counts (work.sql) both start with this text,
-- so the dots and the numbers always agree.
-- $1 subject, $2 workspace slug, $3 start of the window, $4 its end (cut to now),
-- $5 unit path prefix or NULL, $6 tree cover classes, $7 large fires only.
WITH grants AS MATERIALIZED (
    SELECT * FROM alert_grants WHERE oidc_subject = $1 AND slug = $2
), hotspots AS (
    SELECT m.workspace_id, m.detection_id, m.observed_at, m.forest_class, m.triage_reason, m.hierarchy, m.unit_paths,
           routed.id AS alert_id, routed.unit_paths AS routed_paths, d.geom, d.source, d.product, d.satellite, d.frp_mw, d.confidence,
           im.incident_id, COALESCE(fire.is_large, false) AS large
    FROM detection_matches m
    JOIN detections d ON (d.id, d.observed_at) = (m.detection_id, m.observed_at)
    LEFT JOIN alerts routed ON (routed.workspace_id, routed.detection_id) = (m.workspace_id, m.detection_id)
    LEFT JOIN incident_members im ON im.alert_id = routed.id
    LEFT JOIN incidents fire ON fire.id = im.incident_id
    WHERE d.source <> 'lsasaf'
      AND d.observed_at BETWEEN $3::timestamptz AND least($4::timestamptz, now())
      AND m.observed_at BETWEEN $3::timestamptz AND least($4::timestamptz, now())
      AND m.forest_class = ANY($6::text[])
      AND (NOT $7::boolean OR fire.is_large)
      AND EXISTS (
          SELECT FROM grants g WHERE g.workspace_id = m.workspace_id AND
              ((($5::ltree IS NULL OR m.unit_paths <@ $5) AND match_under_grant(m.hierarchy_unit_paths, g.hierarchy_id, g.unit_path, g.depth))
              OR (($5::ltree IS NULL OR routed.unit_paths <@ $5)
                  AND dispatch_detection_visible(routed, g.can_review, g.hierarchy_id, g.unit_path, g.depth)))
      )
)
