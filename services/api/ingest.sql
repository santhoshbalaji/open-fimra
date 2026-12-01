WITH input AS MATERIALIZED (
    SELECT r.*,
           ST_SetSRID(ST_Point(r.longitude, r.latitude), 4326) AS geom
    FROM jsonb_to_recordset($1::jsonb) AS r(
        source_key text, source_key_minute timestamptz, satellite text, instrument text, observed_at timestamptz,
        longitude float8, latitude float8, scan_m real, track_m real, brightness_k real,
        frp_mw real, confidence text, day_night text, raw jsonb
    )
    WHERE $9::bytea IS NULL OR ST_Covers(ST_GeomFromEWKB($9), ST_SetSRID(ST_Point(r.longitude, r.latitude), 4326))
),
inserted AS (
    INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at,
                            geom, scan_m, track_m, brightness_k, frp_mw, confidence, day_night, raw,
                            ingest_run_id, workspace_id)
    SELECT DISTINCT ON (source_key) $2, $3, source_key, satellite, instrument, observed_at,
           geom, scan_m, track_m,
           brightness_k, frp_mw, NULLIF(confidence, ''), NULLIF(day_night, ''), COALESCE(raw, '{}'),
           $5, $6
    FROM input i
    -- FIRMS archive keys include the UTC acquisition minute, so the
    -- partitioned unique constraint suffices for the historical batches.
    WHERE $10::boolean OR NOT EXISTS (
        SELECT FROM detections d
        WHERE (d.source, d.source_key) = ($2, i.source_key)
          AND d.observed_at >= COALESCE(i.source_key_minute, '-infinity')
          AND d.observed_at <= COALESCE(i.source_key_minute + interval '1 minute', 'infinity')
        -- Keep a parameterized key lookup, including for native IDs without a time bound.
        OFFSET 0
    )
    ORDER BY source_key, observed_at
    ON CONFLICT DO NOTHING
    RETURNING id, observed_at, geom, satellite, scan_m, track_m
),
-- FIRMS NRT/SP keep their exact-minute rule. Across NOAA and FIRMS the
-- timestamps can differ because NOAA provides the start of an ~85 s swath.
-- A candidate can itself be an alias. Link directly to its primary and
-- reserve one record per arriving source/product in each observation.
nearest AS (
    SELECT i.id, i.observed_at, e.primary_id, e.primary_observed_at, e.distance_m
    FROM inserted i
    CROSS JOIN LATERAL (
        SELECT p.id AS primary_id, p.observed_at AS primary_observed_at,
               ST_Distance(e.geom::geography, i.geom::geography) AS distance_m
        FROM detections e
        LEFT JOIN detection_links alias ON (alias.detection_id, alias.observed_at) = (e.id, e.observed_at)
        -- A primary reached through an alias can be outside the candidate window.
        CROSS JOIN LATERAL (
            SELECT p.id, p.observed_at, p.source, p.product FROM detections p
            WHERE p.id = COALESCE(alias.primary_id, e.id)
              AND p.observed_at = COALESCE(alias.primary_observed_at, e.observed_at)
            LIMIT 1
        ) p
        WHERE e.workspace_id IS NOT DISTINCT FROM $6::uuid
          AND e.observed_at >= $11::timestamptz
          AND e.observed_at <= $12::timestamptz
          AND e.observed_at >= i.observed_at - interval '2 minutes'
          AND e.observed_at <= i.observed_at + interval '2 minutes'
          AND CASE e.source
              WHEN $2 THEN e.product = NULLIF($4::text, '')
               AND e.observed_at = i.observed_at AND e.satellite IS NOT DISTINCT FROM i.satellite
               AND ST_DWithin(e.geom::geography, i.geom::geography,
                              GREATEST(i.scan_m, i.track_m, 375) / 2)
              WHEN $8 THEN e.product = ANY($7::text[])
               AND CASE upper(i.satellite) WHEN '1' THEN 'N20' WHEN '2' THEN 'N21' ELSE upper(i.satellite) END
                   = CASE upper(e.satellite) WHEN '1' THEN 'N20' WHEN '2' THEN 'N21' ELSE upper(e.satellite) END
               AND ST_DWithin(e.geom::geography, i.geom::geography,
                   GREATEST(CASE WHEN $2 = 'firms' THEN i.scan_m ELSE e.scan_m END,
                            CASE WHEN $2 = 'firms' THEN i.track_m ELSE e.track_m END,
                            CASE WHEN $2 = 'firms' AND i.scan_m IS NULL AND i.track_m IS NULL THEN e.scan_m
                                 WHEN $2 <> 'firms' AND e.scan_m IS NULL AND e.track_m IS NULL THEN i.scan_m END,
                            375) / 2)
          END
          AND (p.source, p.product) <> ($2, $3)
          AND NOT EXISTS (
              SELECT 1 FROM detection_links l
              CROSS JOIN LATERAL (
                  SELECT FROM detections d
                  WHERE (d.id, d.observed_at) = (l.detection_id, l.observed_at)
                    AND (d.source, d.product) = ($2, $3)
                  LIMIT 1
              ) existing
              WHERE (l.primary_id, l.primary_observed_at) = (p.id, p.observed_at)
              OFFSET 0
          )
        ORDER BY (e.source = $2) DESC, distance_m, p.id
        LIMIT 1
    ) e
),
linked AS (
    INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
    SELECT DISTINCT ON (primary_id, primary_observed_at)
           id, observed_at, primary_id, primary_observed_at, 'same_observation', distance_m
    FROM nearest
    ORDER BY primary_id, primary_observed_at, distance_m, id
    ON CONFLICT DO NOTHING
    RETURNING detection_id, observed_at
)
SELECT (SELECT count(*) FROM input)::integer, (SELECT count(*) FROM inserted)::integer,
       (SELECT count(*) FROM linked)::integer, (SELECT max(observed_at) FROM input),
       (SELECT jsonb_object_agg(satellite, newest) FROM (
           SELECT COALESCE(NULLIF(satellite, ''), 'Unknown') AS satellite, max(observed_at) AS newest
           FROM input WHERE $9::bytea IS NOT NULL AND NOT $10::boolean GROUP BY 1
       ) satellites);
