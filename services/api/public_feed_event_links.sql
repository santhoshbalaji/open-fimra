INSERT INTO agency_public_event_members (event_id,source_key)
SELECT id, unnest(source_keys) FROM public_event_updates WHERE applied
ON CONFLICT DO NOTHING;

INSERT INTO agency_public_event_successors (event_id,successor_id)
SELECT id, unnest(successors) FROM public_event_updates WHERE applied
ON CONFLICT DO NOTHING;

-- Resolve chains even if redirects and surviving events arrived in different
-- batches. The newest decision takes precedence when two paths meet.
WITH RECURSIVE carried(incident_id, origin, branch, target, decision, decided_at) AS (
    SELECT l.incident_id,l.event_id,s.successor_id,s.successor_id,l.decision,l.decided_at
    FROM incident_public_event_links l JOIN agency_public_event_successors s USING (event_id)
    UNION
    SELECT c.incident_id,c.origin,c.branch,s.successor_id,c.decision,c.decided_at
    FROM carried c JOIN agency_public_event_successors s ON s.event_id=c.target
), destinations AS MATERIALIZED (
    SELECT c.* FROM carried c JOIN agency_public_events e ON e.id=c.target
    WHERE e.status IS NOT NULL AND c.origin <> c.target
), retired AS (
    DELETE FROM incident_public_event_links l USING destinations d
    WHERE (l.incident_id,l.event_id) = (d.incident_id,d.origin)
      AND NOT EXISTS (
        SELECT FROM agency_public_event_successors s WHERE s.event_id=d.origin
          AND NOT EXISTS (
            SELECT FROM destinations covered
            WHERE (covered.incident_id,covered.origin,covered.branch)=(d.incident_id,d.origin,s.successor_id)
          )
      )
)
INSERT INTO incident_public_event_links AS l (incident_id,event_id,decision,decided_at)
SELECT DISTINCT ON (incident_id,target) incident_id,target,decision,decided_at
FROM destinations
ORDER BY incident_id,target,decided_at DESC,(decision='confirmed') DESC
ON CONFLICT (incident_id,event_id) DO UPDATE
SET decision=excluded.decision, decided_at=excluded.decided_at
WHERE (excluded.decided_at,excluded.decision='confirmed') > (l.decided_at,l.decision='confirmed');
