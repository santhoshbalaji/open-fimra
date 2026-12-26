-- Every record whose partner can depend on the records in $1 and $2. Follow
-- possible pairs and existing links until nothing new is found.
WITH RECURSIVE reached (id, observed_at) AS (
    SELECT * FROM unnest($1::bigint[], $2::timestamptz[])
    UNION
    SELECT next.id, next.observed_at
    FROM reached r
    CROSS JOIN LATERAL (
        SELECT d.* FROM detections d WHERE (d.id, d.observed_at) = (r.id, r.observed_at) LIMIT 1
    ) here
    CROSS JOIN LATERAL (
        (SELECT o.id, o.observed_at
         FROM (
             -- Find the few points nearby first. With the other conditions here, the
             -- planner also reads the time index of a whole pass for each record.
             SELECT * FROM detections
             WHERE observed_at >= $3::timestamptz AND observed_at <= $4::timestamptz
               -- About 2 km, which is wider than any VIIRS pixel.
               AND geom && ST_Expand(here.geom, 0.02)
             OFFSET 0
         ) o
         WHERE here.source IN ('firms', 'noaa_nodd')
           AND o.source = CASE here.source WHEN 'firms' THEN 'noaa_nodd' ELSE 'firms' END
           AND o.observed_at >= here.observed_at - detection_copy_window()
           AND o.observed_at <= here.observed_at + detection_copy_window()
           AND o.workspace_id IS NOT DISTINCT FROM here.workspace_id
           AND regexp_replace(o.product, '_(NRT|SP)$', '_EFIRE') = regexp_replace(here.product, '_(NRT|SP)$', '_EFIRE')
           AND detection_copy_satellite(o.satellite) = detection_copy_satellite(here.satellite)
           AND ST_DWithin(o.geom::geography, here.geom::geography,
                   CASE here.source WHEN 'firms' THEN detection_copy_radius(here.scan_m, here.track_m, o.scan_m)
                                    ELSE detection_copy_radius(o.scan_m, o.track_m, here.scan_m) END)
         OFFSET 0)
        UNION ALL
        (SELECT l.primary_id, l.primary_observed_at FROM detection_links l
         WHERE (l.detection_id, l.observed_at) = (r.id, r.observed_at) OFFSET 0)
        UNION ALL
        (SELECT l.detection_id, l.observed_at FROM detection_links l
         WHERE (l.primary_id, l.primary_observed_at) = (r.id, r.observed_at) OFFSET 0)
    ) next
)
SELECT d.id, d.observed_at, d.source, d.product, d.source_key, d.ingest_run_id, l.primary_id
FROM reached r
CROSS JOIN LATERAL (
    SELECT d.id, d.observed_at, d.source, d.product, d.source_key, d.ingest_run_id
    FROM detections d WHERE (d.id, d.observed_at) = (r.id, r.observed_at) LIMIT 1
) d
LEFT JOIN detection_links l ON (l.detection_id, l.observed_at) = (d.id, d.observed_at)
ORDER BY d.id
