-- The possible pairs between the FIRMS records in $1 and $2 and the NOAA records.
SELECT f.id, n.id, n.distance_m,
       detection_copy_same_readings(f.brightness_k, n.brightness_k, f.frp_mw, n.frp_mw),
       abs(EXTRACT(epoch FROM f.observed_at - n.observed_at))::float8
FROM unnest($1::bigint[], $2::timestamptz[]) AS r (id, observed_at)
CROSS JOIN LATERAL (
    SELECT d.* FROM detections d WHERE (d.id, d.observed_at) = (r.id, r.observed_at) LIMIT 1
) f
CROSS JOIN LATERAL (
    SELECT o.id, o.observed_at, o.brightness_k, o.frp_mw, ST_Distance(f.geom::geography, o.geom::geography) AS distance_m
    FROM (
        SELECT * FROM detections
        WHERE observed_at >= $3::timestamptz AND observed_at <= $4::timestamptz
          -- About 2 km, which is wider than any VIIRS pixel.
          AND geom && ST_Expand(f.geom, 0.02)
        OFFSET 0
    ) o
    WHERE o.source = 'noaa_nodd'
      AND o.observed_at >= f.observed_at - detection_copy_window()
      AND o.observed_at <= f.observed_at + detection_copy_window()
      AND o.workspace_id IS NOT DISTINCT FROM f.workspace_id
      AND o.product = regexp_replace(f.product, '_(NRT|SP)$', '_EFIRE')
      AND detection_copy_satellite(o.satellite) = detection_copy_satellite(f.satellite)
      AND ST_DWithin(o.geom::geography, f.geom::geography, detection_copy_radius(f.scan_m, f.track_m, o.scan_m))
    OFFSET 0
) n
