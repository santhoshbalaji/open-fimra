-- +goose NO TRANSACTION
-- +goose Up
SET lock_timeout = '5s';

-- The publisher runs both queries on every cycle. Without these indexes each
-- one reads the whole revision history.
-- Remove only invalid indexes left by an interrupted concurrent build. Valid
-- ones may already exist and stay in use.
-- +goose StatementBegin
DO $$
DECLARE
    leftover regclass;
BEGIN
    FOR leftover IN
        SELECT indexrelid FROM pg_index
        WHERE NOT indisvalid AND indexrelid IN (
            to_regclass('fire_event_publication_notable_idx'),
            to_regclass('fire_event_publication_fixed_heat_idx'))
    LOOP
        EXECUTE 'DROP INDEX ' || leftover;
    END LOOP;
END;
$$;
-- +goose StatementEnd
CREATE INDEX CONCURRENTLY IF NOT EXISTS fire_event_publication_notable_idx
    ON fire_event_revisions (recorded_at)
    WHERE summary->>'tier' IN ('tracked', 'large');
CREATE INDEX CONCURRENTLY IF NOT EXISTS fire_event_publication_fixed_heat_idx
    ON fire_event_revisions (event_id, revision)
    WHERE summary->>'tier' = 'persistent_stationary_heat' AND summary->>'lineage_state' = 'current';

RESET lock_timeout;

-- +goose Down
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_fixed_heat_idx;
DROP INDEX CONCURRENTLY IF EXISTS fire_event_publication_notable_idx;
RESET lock_timeout;
