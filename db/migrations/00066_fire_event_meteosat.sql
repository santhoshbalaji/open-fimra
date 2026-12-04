-- +goose Up
SET LOCAL lock_timeout = '5s';

ALTER TABLE fire_event_products ADD COLUMN meteosat jsonb
    CHECK (jsonb_typeof(meteosat) = 'object');

-- Track the current owner separately from immutable revision products. A
-- transfer can then revise both owners together, even across worker batches.
CREATE TABLE fire_event_meteosat_members (
    parameter_version text NOT NULL,
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    event_id text NOT NULL,
    PRIMARY KEY (parameter_version, detection_id, observed_at),
    FOREIGN KEY (parameter_version, event_id) REFERENCES fire_events (parameter_version, event_id)
);
CREATE INDEX fire_event_meteosat_members_event_idx ON fire_event_meteosat_members (event_id);

-- +goose Down
SET LOCAL lock_timeout = '5s';

DROP TABLE fire_event_meteosat_members;
ALTER TABLE fire_event_products DROP COLUMN meteosat;
