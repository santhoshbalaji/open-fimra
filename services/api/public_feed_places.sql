-- The department's own records of hotspots the Fire Map has just placed in a
-- district, which are not matched yet because they waited for that place.
-- $1 places from the snapshot, $2 the window in which the two records of one
-- observation are found.
SELECT COALESCE(array_agg(d.id ORDER BY d.id), '{}'), COALESCE(array_agg(d.observed_at ORDER BY d.id), '{}')
FROM jsonb_to_recordset($1::jsonb) r(source_key text, source text, state_code text, observed_at timestamptz)
CROSS JOIN LATERAL (
    SELECT d.id, d.observed_at FROM detections d
    WHERE (d.source, d.source_key) = (r.source, r.source_key) AND d.workspace_id IS NULL
      AND d.observed_at BETWEEN r.observed_at - $2::interval AND r.observed_at + $2::interval
    ORDER BY d.observed_at LIMIT 1
) d
WHERE r.state_code IN (SELECT settings->>'stateCode' FROM workspaces WHERE settings ? 'stateCode')
  AND NOT EXISTS (SELECT FROM detection_links l WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at))
  AND NOT EXISTS (SELECT FROM detection_matches m WHERE (m.detection_id, m.observed_at) = (d.id, d.observed_at));
