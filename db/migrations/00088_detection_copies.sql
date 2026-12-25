-- NOAA and FIRMS report the same satellite observation with different times.
-- NOAA gives the start of a scan of about 85 seconds and FIRMS a whole minute.
-- +goose Up
SET LOCAL lock_timeout = '5s';

-- The longest time between two records of one observation. The API and the
-- publisher keep the same value, and their tests compare it with this one.
CREATE FUNCTION detection_copy_window() RETURNS interval
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT interval '4 minutes' $$;

-- Half a pixel, from the FIRMS size, then the NOAA size, then 375 m.
CREATE FUNCTION detection_copy_radius(firms_scan real, firms_track real, noaa_scan real) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT GREATEST(firms_scan, firms_track, CASE WHEN firms_scan IS NULL AND firms_track IS NULL THEN noaa_scan END,
                    375)::double precision / 2
$$;

CREATE FUNCTION detection_copy_satellite(satellite text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE upper(satellite) WHEN '1' THEN 'N20' WHEN '2' THEN 'N21' ELSE upper(satellite) END
$$;

-- The temperature agrees within 0.05 K and the power within 5%. A missing
-- value never agrees. Round first, because the columns are single precision.
CREATE FUNCTION detection_copy_same_readings(first_k real, second_k real, first_mw real, second_mw real) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT COALESCE(round(abs(first_k - second_k)::numeric, 3) <= 0.05
                    AND abs(first_mw - second_mw) <= 0.05 * GREATEST(abs(first_mw), abs(second_mw)), false)
$$;

-- Each NOAA record that shares an observation with a FIRMS record. Select
-- WHERE NOT same_readings to find the pairs whose readings differ.
CREATE VIEW detection_copy_pairs AS
WITH pairs AS (
    SELECT detection_id AS a, observed_at AS a_at, primary_id AS b, primary_observed_at AS b_at, linked_at
    FROM detection_links
    UNION ALL
    SELECT x.detection_id, x.observed_at, y.detection_id, y.observed_at, GREATEST(x.linked_at, y.linked_at)
    FROM detection_links x JOIN detection_links y USING (primary_id, primary_observed_at)
    WHERE x.detection_id <> y.detection_id
)
SELECT n.id AS noaa_id, n.observed_at AS noaa_observed_at, n.source_key AS noaa_source_key, n.product AS noaa_product,
       f.id AS firms_id, f.observed_at AS firms_observed_at, f.source_key AS firms_source_key, f.product AS firms_product,
       ST_Distance(f.geom::geography, n.geom::geography) AS distance_m,
       n.brightness_k AS noaa_brightness_k, f.brightness_k AS firms_brightness_k,
       n.frp_mw AS noaa_frp_mw, f.frp_mw AS firms_frp_mw,
       detection_copy_same_readings(f.brightness_k, n.brightness_k, f.frp_mw, n.frp_mw) AS same_readings,
       p.linked_at
FROM (SELECT a, a_at, b, b_at, linked_at FROM pairs
      UNION
      SELECT b, b_at, a, a_at, linked_at FROM pairs) p
JOIN detections n ON (n.id, n.observed_at) = (p.a, p.a_at) AND n.source = 'noaa_nodd'
JOIN detections f ON (f.id, f.observed_at) = (p.b, p.b_at) AND f.source = 'firms';

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION mark_fire_map_publish_days() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    records text := '';
    revisions text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        records := 'SELECT observed_at FROM before_rows';
        IF TG_TABLE_NAME = 'detection_links' THEN
            records := records || ' UNION ALL SELECT primary_observed_at FROM before_rows';
        END IF;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF records <> '' THEN records := records || ' UNION ALL '; END IF;
        records := records || 'SELECT observed_at FROM after_rows';
        IF TG_TABLE_NAME = 'detection_links' THEN
            records := records || ' UNION ALL SELECT primary_observed_at FROM after_rows';
        END IF;
    END IF;
    -- Two records of one observation can lie on both sides of UTC midnight.
    revisions := format($sql$
        INSERT INTO fire_map_publish_days AS current (day, relation, revision)
        SELECT DISTINCT ((observed_at + shift) AT TIME ZONE 'UTC')::date,
                        %L, pg_current_xact_id()
        FROM (%s) records
        CROSS JOIN (VALUES (-detection_copy_window()), (detection_copy_window())) AS offsets(shift)
        ORDER BY 1
        ON CONFLICT (day, relation) DO UPDATE SET revision = excluded.revision
        WHERE current.revision <> excluded.revision
    $sql$, TG_TABLE_NAME, records);
    EXECUTE revisions;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

-- +goose Down
SET LOCAL lock_timeout = '5s';
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION mark_fire_map_publish_days() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    records text := '';
    revisions text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        records := 'SELECT observed_at FROM before_rows';
        IF TG_TABLE_NAME = 'detection_links' THEN
            records := records || ' UNION ALL SELECT primary_observed_at FROM before_rows';
        END IF;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF records <> '' THEN records := records || ' UNION ALL '; END IF;
        records := records || 'SELECT observed_at FROM after_rows';
        IF TG_TABLE_NAME = 'detection_links' THEN
            records := records || ' UNION ALL SELECT primary_observed_at FROM after_rows';
        END IF;
    END IF;
    -- Links across UTC midnight can span up to two minutes.
    revisions := format($sql$
        INSERT INTO fire_map_publish_days AS current (day, relation, revision)
        SELECT DISTINCT ((observed_at + shift) AT TIME ZONE 'UTC')::date,
                        %L, pg_current_xact_id()
        FROM (%s) records
        CROSS JOIN (VALUES (interval '-2 minutes'), (interval '2 minutes')) AS offsets(shift)
        ORDER BY 1
        ON CONFLICT (day, relation) DO UPDATE SET revision = excluded.revision
        WHERE current.revision <> excluded.revision
    $sql$, TG_TABLE_NAME, records);
    EXECUTE revisions;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd
DROP VIEW detection_copy_pairs;
DROP FUNCTION detection_copy_same_readings(real, real, real, real);
DROP FUNCTION detection_copy_satellite(text);
DROP FUNCTION detection_copy_radius(real, real, real);
DROP FUNCTION detection_copy_window();
