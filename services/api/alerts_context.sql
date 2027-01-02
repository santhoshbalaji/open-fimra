-- What the case panel shows beside the steps: the satellite passes of the
-- case and its incident with each pixel, the hotspots within 5 km in earlier
-- seasons (November to June), and how many pictures were added.
WITH target AS (
    SELECT a.*, d.geom FROM alerts a JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
    WHERE a.id = $3 AND EXISTS (SELECT FROM alert_roles($1, $2, $3))
), members AS (
    SELECT d.* FROM target a
    LEFT JOIN incident_members mine ON mine.alert_id = a.id
    JOIN alerts x ON x.id = a.id OR x.id IN (SELECT alert_id FROM incident_members WHERE incident_id = mine.incident_id)
    JOIN detections d ON (d.id, d.observed_at) = (x.detection_id, x.observed_at)
    WHERE d.source <> 'lsasaf'
), passes AS (
    SELECT min(observed_at) AS at, max(satellite) AS satellite, max(instrument) AS instrument, count(*) AS hotspots,
           jsonb_agg(jsonb_build_object('id', id::text, 'longitude', ST_X(geom), 'latitude', ST_Y(geom),
                                        'scan', scan_m, 'track', track_m) ORDER BY id) AS pixels
    FROM members GROUP BY satellite_pass(satellite, product, observed_at)
), seasons AS (
    SELECT extract(year FROM m.observed_at AT TIME ZONE 'Asia/Kolkata' - interval '10 months')::int AS season, count(*) AS hotspots
    FROM target a JOIN detection_matches m ON m.workspace_id = a.workspace_id
    JOIN detections d ON (d.id, d.observed_at) = (m.detection_id, m.observed_at)
    WHERE d.source <> 'lsasaf' AND ST_DWithin(d.geom::geography, a.geom::geography, 5000)
      AND extract(month FROM m.observed_at AT TIME ZONE 'Asia/Kolkata') NOT IN (7, 8, 9, 10)
      AND m.observed_at < make_timestamptz(extract(year FROM a.observed_at AT TIME ZONE 'Asia/Kolkata' - interval '10 months')::int,
                                           11, 1, 0, 0, 0, 'Asia/Kolkata')
    GROUP BY 1
)
SELECT jsonb_build_object(
    'passes', COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.at) FROM passes p), '[]'),
    'seenBefore', COALESCE((SELECT jsonb_agg(jsonb_build_object('season', season, 'hotspots', hotspots) ORDER BY season DESC) FROM seasons), '[]'),
    'pictures', (SELECT count(*) FROM attachments t JOIN target a ON t.alert_id = a.id WHERE t.content_type LIKE 'image/%'))
FROM target
