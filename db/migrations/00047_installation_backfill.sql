-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE installation_backfill_progress (
    job_id bigint PRIMARY KEY REFERENCES river_job (id) ON DELETE CASCADE,
    progress jsonb NOT NULL
);

CREATE INDEX ingest_runs_installation_backfill_idx
    ON ingest_runs (coverage_key, status, product, window_start)
    INCLUDE (window_end)
    WHERE kind = 'backfill' AND workspace_id IS NULL AND source = 'firms'
      AND status IN ('succeeded', 'failed') AND coverage_key IS NOT NULL;

-- In combination with the existing per-partition GiST index on geom.
CREATE INDEX detections_source_satellite_time_idx ON detections (source, satellite, observed_at);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP INDEX detections_source_satellite_time_idx;
DROP INDEX ingest_runs_installation_backfill_idx;
DROP TABLE installation_backfill_progress;
