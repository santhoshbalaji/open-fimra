BEGIN;

INSERT INTO workspaces (slug, name, boundary, extended_incident_response)
SELECT 'migration-' || i, 'Synthetic workspace ' || i,
       ST_Multi(ST_MakeEnvelope(84 + i, 16, 88 + i, 18, 4326)), false
FROM generate_series(1, 3) AS workspaces(i);

INSERT INTO users (oidc_subject, username, display_name)
VALUES ('migration-fixture-user', 'migration-fixture-user', 'Synthetic operator');
SELECT ensure_detection_partition('2000-02-01');

INSERT INTO ingest_runs (workspace_id, source, product, window_start, window_end, status,
                         fetched_at, finished_at, latest_observed_at, fetched, inserted, linked)
SELECT w.id, v.source, v.product, '2000-02-01', '2000-02-02', 'succeeded',
       '2000-02-02', '2000-02-02', '2000-02-01 12:00+00', 1, 1, v.linked
FROM (VALUES ('migration-1', 'firms', 'VIIRS_NOAA20_NRT', 0),
             ('migration-2', 'noaa_nodd', 'VIIRS_NOAA20_EFIRE', 1),
             ('migration-1', 'lsasaf', 'SEVIRI_IODC_FRP', 0)) v(slug, source, product, linked)
JOIN workspaces w USING (slug);

INSERT INTO detections (source, product, source_key, satellite, observed_at, geom, ingest_run_id, workspace_id)
SELECT source, product, COALESCE(CASE WHEN source = 'lsasaf' THEN workspace_id::text || ':' END, '') || source,
       CASE WHEN source = 'lsasaf' THEN 'Meteosat-9' ELSE 'N20' END,
       latest_observed_at, ST_SetSRID(ST_Point(87.25, 17), 4326), id,
       CASE WHEN source = 'lsasaf' THEN workspace_id END
FROM ingest_runs;

INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
SELECT n.id, n.observed_at, f.id, f.observed_at, 'same_observation', 0
FROM detections n, detections f WHERE n.source = 'noaa_nodd' AND f.source = 'firms';

INSERT INTO detection_matches (workspace_id, detection_id, observed_at, forest_class, triage_reason, boundary_snapshot)
SELECT w.id, d.id, d.observed_at, 'inside', 'no_unit', '{"forestClass":"inside"}'
FROM workspaces w JOIN detections d ON d.source = 'firms' OR d.workspace_id = w.id;

INSERT INTO lsasaf_scans (workspace_id, slot, first_listed_at, validated_at)
SELECT workspace_id, observed_at, observed_at + interval '10 minutes', observed_at + interval '13 minutes'
FROM detections WHERE source = 'lsasaf';

INSERT INTO lsasaf_cases (workspace_id, line, pixel, first_slot, last_slot)
SELECT workspace_id, 101, 42, observed_at, observed_at FROM detections WHERE source = 'lsasaf';

INSERT INTO lsasaf_pixels (workspace_id, detection_id, slot, case_id, footprint)
SELECT d.workspace_id, d.id, d.observed_at, c.id, ST_MakeEnvelope(87.23, 16.98, 87.27, 17.02, 4326)
FROM detections d JOIN lsasaf_cases c ON c.workspace_id = d.workspace_id
WHERE d.source = 'lsasaf';

INSERT INTO alerts (workspace_id, detection_id, observed_at, queue, hierarchy, hierarchy_unit_paths,
                    unit_paths, forest_class, triage_reason, layer_version_ids, boundary_snapshot)
SELECT workspace_id, detection_id, observed_at, 'triage', hierarchy, hierarchy_unit_paths,
       unit_paths, forest_class, triage_reason, layer_version_ids, boundary_snapshot
FROM detection_matches;

UPDATE lsasaf_cases c SET alert_id = a.id
FROM alerts a JOIN lsasaf_pixels p ON (p.workspace_id, p.detection_id, p.slot)
    = (a.workspace_id, a.detection_id, a.observed_at)
WHERE p.case_id = c.id;

WITH moved AS (
    UPDATE workflow_instances wi
    SET current_step = CASE w.slug WHEN 'migration-2' THEN 'acknowledged' ELSE 'false_alarm' END
    FROM alerts a JOIN workspaces w ON w.id = a.workspace_id
    WHERE a.id = wi.alert_id AND w.slug IN ('migration-2', 'migration-3')
    RETURNING wi.alert_id, wi.template_id, wi.current_step
)
INSERT INTO step_log (alert_id, template_id, from_step, to_step, user_id, occurred_at, note)
SELECT alert_id, template_id, 'new', current_step,
       (SELECT id FROM users WHERE oidc_subject = 'migration-fixture-user'), now(), 'Synthetic transition'
FROM moved;

INSERT INTO feed_health_alerts (workspace_id, source, product, opened_status, status, opened_at, last_checked_at,
                                resolved_at, details)
SELECT w.id, 'firms', 'VIIRS_NOAA20_NRT', 'quiet', v.status, now(), now(),
       CASE WHEN v.status = 'healthy' THEN now() END, '{"fixture":true}'
FROM (VALUES ('migration-1', 'quiet'), ('migration-2', 'healthy')) v(slug, status)
JOIN workspaces w USING (slug);

INSERT INTO notifications (workspace_id, event, event_id, alert_id, recipient_id, channel, status, read_at)
SELECT a.workspace_id, 'alert_new', a.id, a.id, u.id, 'in_app', 'delivered', now()
FROM alerts a CROSS JOIN users u;

INSERT INTO workspace_settings_secrets (workspace_id, name, key_id, nonce, ciphertext, hint, set_at, set_by)
SELECT id, 'firms_map_key', '0123456789abcdef', decode(repeat('ab', 12), 'hex'),
       convert_to(slug, 'UTF8'), 'test',
       CASE slug WHEN 'migration-2' THEN '2000-02-02'::timestamptz ELSE '2000-02-01'::timestamptz END,
       'migration-fixture-user'
FROM workspaces;

CREATE TEMP TABLE migration_baseline (table_name text PRIMARY KEY, rows jsonb);
DO $$
DECLARE
    name text;
BEGIN
    FOREACH name IN ARRAY ARRAY['workspaces', 'detections', 'detection_matches', 'detection_links', 'alerts',
        'incidents', 'incident_members', 'workflow_instances', 'step_log', 'notifications', 'ingest_runs',
        'feed_health_alerts', 'audit_log', 'lsasaf_scans', 'lsasaf_cases', 'lsasaf_pixels', 'workspace_settings_secrets']
    LOOP
        EXECUTE format('INSERT INTO migration_baseline
            SELECT %L, jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) FROM %I t', name, name);
    END LOOP;
    IF (SELECT count(*) FROM alerts) <> 4 OR (SELECT count(DISTINCT current_step) FROM workflow_instances) <> 3
        OR (SELECT count(*) FROM incidents) < 3 OR (SELECT count(*) FROM audit_log) < 6
        OR (SELECT count(*) FROM detection_links) <> 1 OR (SELECT count(*) FROM lsasaf_pixels) <> 1
    THEN
        RAISE EXCEPTION 'migration fixture did not produce the expected agency history';
    END IF;
END $$;
