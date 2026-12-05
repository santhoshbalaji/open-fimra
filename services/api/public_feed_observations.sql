-- Native rows use the original connector identity and the usual routing and
-- deduplication. Keep a Fire Map receipt on the same canonical root, including
-- when the native row already links to an earlier product.
WITH input AS MATERIALIZED (
    SELECT DISTINCT ON (source_key) source_key, source_key_minute, ST_SetSRID(ST_Point(longitude,latitude),4326) AS geom
    FROM jsonb_to_recordset($1::jsonb) r(source_key text, source_key_minute timestamptz, longitude float8, latitude float8)
    WHERE ST_Covers(ST_GeomFromEWKB($3::bytea), ST_SetSRID(ST_Point(longitude,latitude),4326))
    ORDER BY source_key, source_key_minute
), originals AS MATERIALIZED (
    SELECT d.*, COALESCE(l.primary_id,d.id) AS root_id, COALESCE(l.primary_observed_at,d.observed_at) AS root_at
    FROM input i
    CROSS JOIN LATERAL (
        SELECT d.* FROM detections d
        WHERE (d.source,d.source_key) = ($2,i.source_key) AND d.workspace_id IS NULL
          AND d.observed_at BETWEEN $4 AND $5
          AND d.observed_at >= i.source_key_minute AND d.observed_at < i.source_key_minute + interval '1 minute'
        ORDER BY d.observed_at LIMIT 1
    ) d
    LEFT JOIN detection_links l ON (l.detection_id,l.observed_at) = (d.id,d.observed_at)
), receipts AS (
    INSERT INTO detections (source,product,source_key,observed_at,geom,satellite,instrument)
    SELECT 'fire_map', product, source_key, observed_at, geom, satellite, instrument FROM originals
    ON CONFLICT DO NOTHING
    RETURNING id, observed_at, source_key
)
INSERT INTO detection_links (detection_id,observed_at,primary_id,primary_observed_at,reason,distance_m)
SELECT r.id,r.observed_at,o.root_id,o.root_at,'same_observation',0
FROM receipts r JOIN originals o USING (source_key,observed_at);
