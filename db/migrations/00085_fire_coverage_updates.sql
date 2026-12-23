-- +goose Up
-- The event worker refreshes coverage revisions in place. The default threshold
-- is a share of the whole table and would leave days of old row versions
-- behind. A fixed one clears them about once a day in the fire season.
SET LOCAL lock_timeout = '5s';
ALTER TABLE fire_event_revisions SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 50000);
ALTER TABLE fire_event_products SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 50000);

-- +goose Down
SET LOCAL lock_timeout = '5s';
ALTER TABLE fire_event_products RESET (autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold);
ALTER TABLE fire_event_revisions RESET (autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold);
