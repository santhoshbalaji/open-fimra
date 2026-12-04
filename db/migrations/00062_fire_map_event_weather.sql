-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE INDEX fire_event_pass_metrics_observed_at_idx
    ON fire_event_pass_metrics (observed_at, event_id, revision);

CREATE TABLE fire_event_weather (
    event_id text NOT NULL,
    revision integer NOT NULL,
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
    provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance) = 'object'),
    PRIMARY KEY (event_id, revision),
    FOREIGN KEY (event_id, revision) REFERENCES fire_event_revisions (event_id, revision)
);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_event_weather;
DROP INDEX fire_event_pass_metrics_observed_at_idx;
