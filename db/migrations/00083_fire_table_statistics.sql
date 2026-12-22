-- +goose Up
-- The default threshold is a share of the whole table. On these large archives
-- it leaves statistics weeks behind the recent rows that most queries read.
ALTER TABLE fire_event_revisions SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 20000);
ALTER TABLE fire_event_members SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 20000);
ALTER TABLE detection_enrichment SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 20000);

-- +goose Down
ALTER TABLE detection_enrichment RESET (autovacuum_analyze_scale_factor, autovacuum_analyze_threshold);
ALTER TABLE fire_event_members RESET (autovacuum_analyze_scale_factor, autovacuum_analyze_threshold);
ALTER TABLE fire_event_revisions RESET (autovacuum_analyze_scale_factor, autovacuum_analyze_threshold);
