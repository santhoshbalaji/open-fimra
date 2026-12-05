-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE fire_event_era5_weather (
    event_id text NOT NULL,
    revision integer NOT NULL,
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
    provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance) = 'object'),
    PRIMARY KEY (event_id, revision),
    FOREIGN KEY (event_id, revision) REFERENCES fire_event_revisions (event_id, revision)
);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_event_era5_weather;
