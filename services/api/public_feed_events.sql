-- Keep the latest record for each event in the batch. The ledger refreshes a
-- coverage revision in place, so the same revision can arrive again with a
-- higher sequence. Batches apply in sequence order. A checkpoint may
-- overwrite a revision after a ledger restore. Only full checkpoints clear absent IDs.
WITH newest AS (
    SELECT DISTINCT ON (id) * FROM public_event_updates ORDER BY id, revision DESC, sequence DESC
), applied AS (
    INSERT INTO agency_public_events (id,revision,updated_at,status,detail_url,observed_during,location)
    SELECT id,revision,updated_at,status,detail_url,
           CASE WHEN first_seen IS NOT NULL THEN tstzrange(first_seen,last_seen,'[]') END,
           ST_SetSRID(ST_Point(lon,lat),4326)::geography
    FROM newest
    ON CONFLICT (id) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at,
        status=excluded.status, detail_url=excluded.detail_url, observed_during=excluded.observed_during,
        location=excluded.location
    WHERE $1::boolean OR agency_public_events.revision <= excluded.revision
    RETURNING id, revision
), reset_missing AS (
    UPDATE agency_public_events e SET status=NULL, detail_url=NULL, observed_during=NULL, location=NULL
    WHERE $2::boolean AND e.status IS NOT NULL AND NOT EXISTS (SELECT FROM newest n WHERE n.id=e.id)
    RETURNING e.id
), clear_members AS (
    DELETE FROM agency_public_event_members m WHERE m.event_id IN
        (SELECT id FROM applied UNION ALL SELECT id FROM reset_missing)
), clear_successors AS (
    DELETE FROM agency_public_event_successors s
    WHERE EXISTS (SELECT FROM applied a WHERE a.id=s.event_id)
       OR ($2 AND NOT EXISTS (SELECT FROM newest n WHERE n.id=s.event_id))
)
UPDATE public_event_updates u SET applied=true
FROM applied a JOIN newest n USING (id) WHERE (u.id,u.revision,u.sequence) = (n.id,n.revision,n.sequence);
