-- +goose Up
-- Match the VIIRS I-band projection in internal/nodd/pixels.go.
WITH pixels AS (
    SELECT id, observed_at,
           CASE raw->>'FP_FireMask'
               WHEN '7' THEN 'low' WHEN '8' THEN 'nominal' WHEN '9' THEN 'high'
           END AS confidence,
           CASE WHEN raw->>'FP_Sample' ~ '^[0-9]{1,4}$'
                THEN (raw->>'FP_Sample')::integer
           END AS sample
    FROM detections
    WHERE source = 'noaa_nodd'
), offsets AS (
    SELECT id, observed_at, confidence,
           CASE WHEN sample BETWEEN 0 AND 6399
                THEN (3199.5 - LEAST(sample, 6399 - sample))::double precision
           END AS from_nadir
    FROM pixels
), angles AS (
    SELECT id, observed_at, confidence,
           CASE WHEN from_nadir < 1184 THEN 3
                WHEN from_nadir < 1920 THEN 2
                ELSE 1
           END AS aggregation,
           radians(56.28) / 6304 AS pitch,
           CASE WHEN from_nadir IS NOT NULL THEN radians(56.28) / 6304 * (
                    3 * LEAST(from_nadir, 1184)
                    + 2 * LEAST(GREATEST(from_nadir - 1184, 0), 736)
                    + GREATEST(from_nadir - 1920, 0)
                )
           END AS theta
    FROM offsets
), projection AS (
    SELECT id, observed_at, confidence, aggregation, pitch, cos(theta) AS c,
           sqrt((6378137.0 / 7203337.0)::double precision ^ 2 - sin(theta) ^ 2) AS root
    FROM angles
), corrected AS (
    SELECT id, observed_at, confidence,
           (6378137.0 * (c / root - 1) * pitch * aggregation)::real AS scan_m,
           (7203337.0 * (c - root) * (360.0 / 825200.0)::double precision)::real AS track_m
    FROM projection
)
UPDATE detections d
SET confidence = c.confidence, scan_m = c.scan_m, track_m = c.track_m
FROM corrected c
WHERE (d.id, d.observed_at) = (c.id, c.observed_at)
  AND (d.confidence, d.scan_m, d.track_m) IS DISTINCT FROM (c.confidence, c.scan_m, c.track_m);

-- +goose Down
-- The corrected observations remain valid after a schema rollback.
SELECT 1;
