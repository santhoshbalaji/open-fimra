BEGIN;

INSERT INTO workspaces (slug, name, boundary, extended_incident_response)
SELECT 'shared-pixel-' || n, 'Synthetic workspace ' || n,
       ST_Multi(ST_MakeEnvelope(85 + n, 16, 89 + n, 18, 4326)), false
FROM generate_series(1, 2) AS workspace(n);

INSERT INTO users (oidc_subject, username, display_name)
VALUES ('shared-pixel-user', 'shared-pixel-user', 'Synthetic operator');

SELECT ensure_detection_partition('2000-02-01');

INSERT INTO ingest_runs (workspace_id, installation_poll, source, product, window_start, window_end, status,
                         fetched_at, finished_at, latest_observed_at, fetched, inserted)
SELECT NULL, true, 'lsasaf', 'SEVIRI_IODC_FRP', '2000-02-01', '2000-02-02', 'succeeded',
       '2000-02-02', '2000-02-02', '2000-02-01 12:30+00', 4, 4;

CREATE TEMP VIEW migration_pixel_input AS
SELECT slot::timestamptz AS slot, line::smallint, pixel::smallint, lon::float8,
       format('lsasaf:SEVIRI_IODC_FRP:%s:%s:%s', to_char(slot::timestamp, 'YYYYMMDDHH24MI'), line, pixel) AS source_key,
       ST_SetSRID(ST_Point(lon, 17), 4326) AS geom,
       ST_MakeEnvelope(lon - 0.02, 16.98, lon + 0.02, 17.02, 4326) AS footprint
FROM (VALUES ('2000-02-01 12:00+00', 101, 42, 88.25),
             ('2000-02-01 12:30+00', 101, 42, 88.25),
             ('2000-02-01 12:30+00', 101, 43, 88.30),
             ('2000-02-01 12:30+00', 101, 44, 96.00)) p(slot, line, pixel, lon);

INSERT INTO lsasaf_feed_scans (slot, first_listed_at, validated_at, coverage_keys, pixels, ingest_run_id)
SELECT s.slot, s.slot + interval '10 minutes', s.slot + interval '13 minutes', ARRAY['\x1234'::bytea],
       COALESCE(jsonb_agg(jsonb_build_object('source_key', p.source_key, 'line', p.line, 'pixel', p.pixel,
           'longitude', p.lon, 'latitude', 17, 'satellite', 'Meteosat-9', 'instrument', 'SEVIRI',
           'raw', '{}', 'footprint', ST_AsGeoJSON(p.footprint, 15)::jsonb))
           FILTER (WHERE p.source_key IS NOT NULL), '[]'),
       (SELECT id FROM ingest_runs WHERE source = 'lsasaf')
FROM generate_series('2000-02-01 12:00+00'::timestamptz, '2000-02-01 12:30+00', interval '15 minutes') s(slot)
LEFT JOIN migration_pixel_input p USING (slot)
GROUP BY s.slot;

INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom, ingest_run_id, workspace_id)
SELECT 'lsasaf', 'SEVIRI_IODC_FRP', w.id::text || ':' || p.source_key, 'Meteosat-9', 'SEVIRI',
       p.slot, p.geom, s.ingest_run_id, w.id
FROM workspaces w CROSS JOIN migration_pixel_input p JOIN lsasaf_feed_scans s USING (slot)
WHERE p.pixel = 42 OR (w.slug = 'shared-pixel-2' AND p.pixel = 43)
ORDER BY w.slug, p.slot, p.pixel;

UPDATE detections d SET raw = '{"fixtureRevision":"later publication"}'
FROM workspaces w WHERE d.workspace_id = w.id AND w.slug = 'shared-pixel-2'
  AND d.source_key LIKE '%:200002011230:101:42';

INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom)
VALUES ('firms', 'VIIRS_NOAA20_NRT', 'fixture-point', 'NOAA-20', 'VIIRS', '2000-02-01 12:32+00',
           ST_SetSRID(ST_Point(88.25, 17), 4326)),
       ('noaa_nodd', 'VIIRS_NOAA20_EFIRE', 'fixture-alias', 'NOAA-20', 'VIIRS', '2000-02-01 12:32+00',
           ST_SetSRID(ST_Point(88.25, 17), 4326));

INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
SELECT n.id, n.observed_at, f.id, f.observed_at, 'same_observation', 0
FROM detections n, detections f WHERE n.source = 'noaa_nodd' AND f.source = 'firms';

INSERT INTO detection_matches (workspace_id, detection_id, observed_at, forest_class, forest_distance_m, triage_reason, boundary_snapshot)
SELECT w.id, d.id, d.observed_at,
       CASE w.slug WHEN 'shared-pixel-1' THEN 'inside' ELSE 'near_edge' END,
       CASE w.slug WHEN 'shared-pixel-1' THEN 0 ELSE 23 END, 'no_unit',
       jsonb_build_object('candidateBeats', jsonb_build_array(w.slug))
FROM workspaces w JOIN detections d
ON d.workspace_id = w.id OR (d.source = 'firms' AND w.slug = 'shared-pixel-1');

INSERT INTO lsasaf_scans (workspace_id, slot, first_listed_at, validated_at)
SELECT w.id, s.slot, s.first_listed_at, s.validated_at FROM workspaces w CROSS JOIN lsasaf_feed_scans s;

INSERT INTO lsasaf_cases (workspace_id, line, pixel, first_slot, last_slot)
SELECT w.id, p.line, p.pixel, min(p.slot), max(p.slot)
FROM workspaces w CROSS JOIN migration_pixel_input p
WHERE p.pixel = 42 OR (w.slug = 'shared-pixel-2' AND p.pixel = 43)
GROUP BY w.id, p.line, p.pixel;

INSERT INTO lsasaf_pixels (workspace_id, detection_id, slot, case_id, footprint)
SELECT d.workspace_id, d.id, p.slot, c.id, p.footprint
FROM detections d JOIN migration_pixel_input p ON d.source_key = d.workspace_id::text || ':' || p.source_key
JOIN lsasaf_cases c ON (c.workspace_id, c.line, c.pixel) = (d.workspace_id, p.line, p.pixel);

INSERT INTO alerts (workspace_id, detection_id, observed_at, queue, hierarchy, hierarchy_unit_paths,
                    unit_paths, forest_class, triage_reason, layer_version_ids, boundary_snapshot)
SELECT m.workspace_id, m.detection_id, m.observed_at, 'triage', m.hierarchy, m.hierarchy_unit_paths,
       m.unit_paths, m.forest_class, m.triage_reason, m.layer_version_ids, m.boundary_snapshot
FROM detection_matches m JOIN workspaces w ON w.id = m.workspace_id
JOIN detections d ON (d.id, d.observed_at) = (m.detection_id, m.observed_at)
WHERE d.source = 'firms'
   OR (w.slug = 'shared-pixel-2' AND d.source_key LIKE '%:200002011230:101:42');

UPDATE lsasaf_cases c SET alert_id = a.id
FROM alerts a JOIN lsasaf_pixels p ON (p.workspace_id, p.detection_id, p.slot) =
    (a.workspace_id, a.detection_id, a.observed_at)
WHERE c.id = p.case_id;

WITH moved AS (
    UPDATE workflow_instances wi SET current_step = 'acknowledged'
    FROM alerts a JOIN workspaces w ON w.id = a.workspace_id
    WHERE wi.alert_id = a.id AND w.slug = 'shared-pixel-2'
    RETURNING wi.alert_id, wi.template_id
)
INSERT INTO step_log (alert_id, template_id, from_step, to_step, user_id, occurred_at, note)
SELECT alert_id, template_id, 'new', 'acknowledged',
       (SELECT id FROM users WHERE oidc_subject = 'shared-pixel-user'), now(), 'Synthetic duty acknowledgement'
FROM moved;

INSERT INTO notifications (workspace_id, event, event_id, alert_id, recipient_id, channel, status, read_at)
SELECT a.workspace_id, 'alert_new', a.id, a.id, u.id, 'in_app', 'delivered', now()
FROM alerts a CROSS JOIN users u ON CONFLICT DO NOTHING;

WITH requested AS (
    INSERT INTO exports (workspace_id, requested_by, kind, format, filters, requester_roles, row_count, expires_at)
    SELECT id, 'shared-pixel-user', 'alerts', 'geojson', '{}', '[]', 1, now() + interval '1 day'
    FROM workspaces WHERE slug = 'shared-pixel-2' RETURNING id, workspace_id
)
INSERT INTO export_rows (export_id, ordinal, workspace_id, detection_id, observed_at, alert_id, boundary_snapshot)
SELECT e.id, 1, a.workspace_id, a.detection_id, a.observed_at, a.id, a.boundary_snapshot
FROM requested e JOIN alerts a USING (workspace_id);

CREATE TEMP TABLE migration_expected_ids AS
SELECT d.id AS legacy_id, d.observed_at AS slot, d.workspace_id, d.source_key,
       first_value(d.id) OVER (PARTITION BY p.source_key ORDER BY w.slug) AS detection_id
FROM detections d JOIN workspaces w ON w.id = d.workspace_id
JOIN migration_pixel_input p ON d.source_key = w.id::text || ':' || p.source_key;

-- Audit evidence can still name the original workspace's detection.
INSERT INTO audit_log (workspace_id, actor_kind, action, target_type, target_id, details)
SELECT workspace_id, 'system', 'detection.review', 'detection', legacy_id::text, jsonb_build_object('sourceKey', source_key)
FROM migration_expected_ids WHERE legacy_id <> detection_id;

-- The actual confirm path must have linked the FIRMS alert already.
DO $$
BEGIN
    IF (SELECT count(*) FROM lsasaf_cases WHERE confirmed_at IS NOT NULL AND alert_id IS NOT NULL) <> 1
        OR (SELECT count(*) FROM lsasaf_cases WHERE confirmed_at IS NULL AND alert_id IS NOT NULL) <> 1
        OR (SELECT count(*) FROM lsasaf_cases WHERE confirmed_at IS NULL AND alert_id IS NULL) <> 1
        OR (SELECT count(*) FROM notifications) < 2
        OR (SELECT count(*) FROM step_log WHERE to_step = 'acknowledged') <> 1
        OR (SELECT count(*) FROM migration_expected_ids WHERE legacy_id <> detection_id) <> 2
    THEN
        RAISE EXCEPTION 'fixture did not produce the expected watch stages and workflow history';
    END IF;
END $$;

CREATE TEMP TABLE migration46_baseline (table_name text PRIMARY KEY, rows jsonb);
CREATE TEMP TABLE migration46_feed_metadata AS SELECT to_jsonb(s) - 'pixels' AS row FROM lsasaf_feed_scans s;
DO $$
DECLARE
    name text;
BEGIN
    FOREACH name IN ARRAY ARRAY['ingest_runs', 'lsasaf_scans', 'lsasaf_cases', 'incidents',
        'incident_members', 'workflow_instances', 'step_log', 'notifications', 'audit_log', 'detection_links', 'exports']
    LOOP
        EXECUTE format('INSERT INTO migration46_baseline SELECT %L, jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM %I r',
            name, name);
    END LOOP;
    FOREACH name IN ARRAY ARRAY['alerts', 'detection_matches', 'export_rows', 'lsasaf_pixels']
    LOOP
        EXECUTE format('INSERT INTO migration46_baseline
            SELECT %L, jsonb_agg(row ORDER BY row) FROM (
                SELECT to_jsonb(r) || jsonb_build_object(''detection_id'', COALESCE(i.detection_id, r.detection_id)) AS row
                FROM %I r LEFT JOIN migration_expected_ids i ON r.detection_id = i.legacy_id
            ) mapped', name, name);
    END LOOP;
END $$;
