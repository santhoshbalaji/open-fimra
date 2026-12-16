-- Each workspace applies its thresholds to its legacy and installation poll
-- history. A new installation run has no owning workspace.
-- Read each workspace's boundary once, not once per run.
WITH matching AS MATERIALIZED (
    SELECT w.id, w.kind, w.boundary IS NOT NULL AND NOT ST_IsEmpty(w.boundary) AS has_boundary
    FROM workspaces w
    WHERE ($1::uuid IS NULL OR w.id = $1::uuid) AND workspace_matching_enabled(w.settings)
),
feeds AS (
    SELECT w.id AS workspace_id, r.source, r.product, min(r.started_at) AS first_run_at
    FROM matching w
    JOIN ingest_runs r ON r.workspace_id = w.id OR r.installation_poll
    WHERE r.kind = 'poll'
      AND (NOT r.installation_poll OR (w.has_boundary AND (r.source <> 'lsasaf' OR w.kind <> 'national')))
      AND r.started_at <= $2
      AND (r.source <> 'firms' OR r.product = ANY($3::text[]))
      AND NOT (r.source IN ('firms','noaa_nodd') AND EXISTS (
          SELECT FROM agency_public_feed WHERE base_url=$4 AND fresh_until > clock_timestamp()
      ))
    GROUP BY w.id, r.source, r.product
)
SELECT f.workspace_id::text, w.slug, w.settings, f.source, f.product, f.first_run_at,
       last_run.started_at, last_run.status, last_run.error_message,
       success.fetched_at, GREATEST(observed.latest_observed_at, local_observed.latest_observed_at),
       (SELECT count(*) FROM ingest_runs r
        WHERE (r.workspace_id = f.workspace_id OR r.installation_poll)
          AND (r.kind, r.source, r.product) = ('poll', f.source, f.product)
          AND r.status = 'failed' AND r.started_at > $2 - interval '24 hours' AND r.started_at <= $2)::integer,
       processing.records, processing.p95_seconds, processing.within_gate,
       first_seen.records, first_seen.p50_seconds, first_seen.p95_seconds,
       valid_scan.slot, COALESCE(scans.listed,0), scans.p50_seconds, scans.p95_seconds,
       COALESCE(missing.slots,0)
FROM feeds f
JOIN workspaces w ON w.id = f.workspace_id
LEFT JOIN LATERAL (
    SELECT r.started_at, r.status, r.error_message FROM ingest_runs r
    WHERE (r.workspace_id = f.workspace_id OR r.installation_poll)
      AND (r.kind, r.source, r.product) = ('poll', f.source, f.product)
      AND r.started_at <= $2
    ORDER BY r.started_at DESC, r.id DESC LIMIT 1
) last_run ON true
LEFT JOIN LATERAL (
    SELECT r.fetched_at FROM ingest_runs r
    WHERE (r.workspace_id = f.workspace_id OR r.installation_poll)
      AND (r.kind, r.source, r.product) = ('poll', f.source, f.product)
      AND r.status = 'succeeded' AND r.started_at <= $2
    ORDER BY r.started_at DESC, r.id DESC LIMIT 1
) success ON true
-- Each poll records the newest observation in its rolling window, so the
-- latest observation is usually in the last successful poll. Look back 90 days
-- for a feed that has been quiet for longer than the window.
LEFT JOIN LATERAL (
    SELECT max(r.latest_observed_at) AS latest_observed_at FROM ingest_runs r
    WHERE r.workspace_id = f.workspace_id
      AND (r.kind, r.source, r.product) = ('poll', f.source, f.product)
      AND (r.status = 'succeeded' OR (f.source = 'lsasaf' AND r.fetched_at IS NOT NULL))
      AND r.started_at > $2 - interval '90 days' AND r.started_at <= $2
) observed ON true
LEFT JOIN LATERAL (
    SELECT d.observed_at AS latest_observed_at
    FROM detections d JOIN ingest_runs r ON r.id = d.ingest_run_id
    WHERE (r.installation_poll OR f.source = 'lsasaf') AND (r.source, r.product) = (f.source, f.product)
      AND (r.status = 'succeeded' OR r.fetched_at IS NOT NULL)
      AND r.started_at <= $2 AND r.started_at > $2 - interval '90 days'
      AND d.observed_at <= $2 AND d.observed_at > $2 - interval '90 days'
      AND CASE WHEN f.source = 'lsasaf' THEN EXISTS (
          SELECT FROM lsasaf_workspace_pixels p
          WHERE (p.workspace_id, p.detection_id, p.slot) = (f.workspace_id, d.id, d.observed_at)
      ) ELSE detection_in_workspace(w, d.geom) END
    ORDER BY d.observed_at DESC LIMIT 1
) local_observed ON true
-- Processing time for the 20-minute release gate, over the last 7 days. A
-- record new in a comparable response could have been published as early as
-- the previous fetch, so the time from that fetch to the match is an upper
-- estimate of the time from publication to processing.
LEFT JOIN LATERAL (
    WITH delays AS (
        SELECT extract(epoch FROM m.matched_at - r.previous_fetched_at)::float8 AS seconds
        FROM ingest_runs r
        JOIN detections d ON d.ingest_run_id = r.id
        JOIN detection_matches m
          ON (m.workspace_id, m.detection_id, m.observed_at) = (f.workspace_id, d.id, d.observed_at)
        WHERE (r.workspace_id = f.workspace_id OR r.installation_poll)
          AND (r.kind, r.source, r.product) = ('poll', f.source, f.product)
          AND f.source <> 'cdse'
          AND r.previous_fetched_at IS NOT NULL AND r.fetched_at > $2 - interval '7 days' AND r.fetched_at <= $2
          AND d.observed_at >= r.window_start AND d.observed_at <= r.fetched_at
          AND m.matched_at >= r.fetched_at AND m.matched_at <= $2
        UNION ALL
        -- CDSE provides publication timestamps and shares the inserting run
        -- across every workspace that classified the observation.
        SELECT extract(epoch FROM m.matched_at - (d.raw->>'published_at')::timestamptz)::float8
        FROM ingest_runs r
        JOIN detections d ON d.ingest_run_id = r.id
        JOIN detection_matches m
          ON (m.workspace_id, m.detection_id, m.observed_at) = (f.workspace_id, d.id, d.observed_at)
        WHERE f.source = 'cdse' AND (r.kind, r.source, r.product) = ('poll', f.source, f.product)
          AND r.fetched_at > $2 - interval '7 days' AND r.fetched_at <= $2
          AND (d.raw->>'published_at')::timestamptz <= m.matched_at AND m.matched_at <= $2
    )
    SELECT count(*)::integer AS records,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds) AS p95_seconds,
           avg((seconds <= 1200)::integer)::float8 AS within_gate
    FROM delays
) processing ON true
-- Acquisition to the response that first stored the record. This includes
-- aliases and is distinct from the release gate above.
LEFT JOIN LATERAL (
    SELECT count(*)::integer AS records,
           percentile_cont(0.50) WITHIN GROUP (ORDER BY lag.seconds) AS p50_seconds,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY lag.seconds) AS p95_seconds
    FROM ingest_runs r
    JOIN detections d ON d.ingest_run_id = r.id
    CROSS JOIN LATERAL (SELECT extract(epoch FROM r.fetched_at - d.observed_at)::float8 AS seconds) lag
    WHERE (r.kind, r.source, r.product) = ('poll', f.source, f.product)
      AND (r.workspace_id = f.workspace_id OR (r.installation_poll AND
          CASE WHEN f.source = 'lsasaf' THEN EXISTS (
              SELECT FROM lsasaf_workspace_pixels p
              WHERE (p.workspace_id, p.detection_id, p.slot) = (f.workspace_id, d.id, d.observed_at)
          ) ELSE d.workspace_id = f.workspace_id OR
                 (d.workspace_id IS NULL AND detection_in_workspace(w, d.geom)) END))
      AND r.fetched_at > $2 - interval '7 days' AND r.fetched_at <= $2 AND lag.seconds >= 0
) first_seen ON true
LEFT JOIN LATERAL (
    SELECT count(*)::int AS listed,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM s.first_listed_at - s.slot)) AS p50_seconds,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM s.first_listed_at - s.slot)) AS p95_seconds
    FROM lsasaf_scans s WHERE f.source = 'lsasaf' AND s.workspace_id = f.workspace_id
      AND s.first_listed_at BETWEEN $2 - interval '7 days' AND $2 AND s.first_listed_at >= s.slot
) scans ON f.source = 'lsasaf'
LEFT JOIN LATERAL (
    SELECT slot FROM lsasaf_scans s WHERE f.source = 'lsasaf' AND s.workspace_id = f.workspace_id
        AND s.validated_at <= $2 AND s.slot <= $2 ORDER BY slot DESC LIMIT 1
) valid_scan ON f.source = 'lsasaf'
-- Allow 45 minutes for publication. A successful HTTP poll can still leave a
-- gap when a listed file was missing or its scan quality failed validation.
LEFT JOIN LATERAL (
    SELECT count(*)::int AS slots
    FROM generate_series(date_bin(interval '15 minutes', GREATEST(f.first_run_at, $2 - interval '24 hours'),
                                    '2000-01-01'::timestamptz) + interval '15 minutes',
                         $2 - interval '45 minutes', interval '15 minutes') expected(slot)
    WHERE f.source = 'lsasaf' AND NOT EXISTS (
        SELECT FROM lsasaf_scans s WHERE s.workspace_id=f.workspace_id AND s.slot=expected.slot AND s.validated_at <= $2
    )
) missing ON f.source = 'lsasaf'
ORDER BY w.slug, f.source, f.product;
