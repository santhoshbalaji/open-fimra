-- +goose NO TRANSACTION
-- +goose Up
SET lock_timeout = '5s';

-- Drop any invalid indexes left by an interrupted concurrent build.
-- Read recent revisions by time, including an earlier catalogue revision
-- carried while a new revision awaits a render slot.
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_recent_idx;
CREATE INDEX CONCURRENTLY fire_event_publication_recent_idx
    ON fire_event_revisions (fire_event_seen_at(summary->>'last_seen'))
    WHERE summary->>'tier' IN ('sighting', 'tracked', 'large');
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_large_idx;
CREATE INDEX CONCURRENTLY fire_event_publication_large_idx
    ON fire_event_revisions ((summary->>'last_seen') DESC NULLS LAST, event_id)
    WHERE summary->>'tier' = 'large';
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_merge_idx;
CREATE INDEX CONCURRENTLY fire_event_publication_merge_idx
    ON fire_events (merged_into) WHERE merged_into IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_member_idx;
CREATE INDEX CONCURRENTLY fire_event_publication_member_idx
    ON fire_event_members (detection_id, observed_at) INCLUDE (event_id);

RESET lock_timeout;

-- +goose Down
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_member_idx;
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_merge_idx;
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_large_idx;
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_recent_idx;
RESET lock_timeout;
