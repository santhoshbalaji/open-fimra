-- This follows hotspots.sql. $8, $9 and $10 are the tile's zoom, x and y.
, bounds AS (
    SELECT ST_TileEnvelope($8, $9, $10) AS tile,
           ST_Transform(ST_TileEnvelope($8, $9, $10, margin => 64.0 / 4096), 4326) AS search
),
points AS (
    SELECT h.detection_id AS id, floor(extract(epoch FROM h.observed_at))::bigint AS observed_at,
           -- The public map's age groups: the last 24 hours, 1 to 3 days, and older.
           CASE WHEN h.observed_at > now() - interval '24 hours' THEN 0
                WHEN h.observed_at > now() - interval '72 hours' THEN 1
                ELSE 2 END AS age,
           h.forest_class, COALESCE(h.alert_id::text, '') AS alert_id, h.large,
           COALESCE(line.levels #>> '{beat,name}', '') AS beat_name,
           COALESCE(line.levels #>> '{range,name}', '') AS range_name,
           COALESCE(line.levels #>> '{division,name}', '') AS division_name,
           h.source, h.satellite,
           ST_AsMVTGeom(ST_Transform(h.geom, 3857), b.tile, 4096, 64) AS geom
    FROM hotspots h CROSS JOIN bounds b
    LEFT JOIN LATERAL (
        SELECT value AS levels FROM jsonb_each(h.hierarchy)
        ORDER BY (value ? 'beat') DESC, (value <> '{}'::jsonb) DESC, key LIMIT 1
    ) line ON true
    WHERE h.geom && b.search
)
SELECT EXISTS (SELECT 1 FROM grants),
       COALESCE((SELECT ST_AsMVT(points, 'detections') FROM points WHERE geom IS NOT NULL), ''::bytea);
