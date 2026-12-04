-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE fire_event_products (
    event_id text NOT NULL,
    revision integer NOT NULL,
    input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
    progression jsonb NOT NULL CHECK (jsonb_typeof(progression) = 'object'),
    frp_by_sensor jsonb NOT NULL CHECK (jsonb_typeof(frp_by_sensor) = 'array'),
    coverage jsonb NOT NULL CHECK (jsonb_typeof(coverage) = 'object'),
    PRIMARY KEY (event_id, revision),
    FOREIGN KEY (event_id, revision) REFERENCES fire_event_revisions (event_id, revision)
);

-- These are per-pass unions of the VIIRS footprints, with holes retained.
CREATE TABLE fire_event_pass_metrics (
    event_id text NOT NULL,
    revision integer NOT NULL,
    pass_key text NOT NULL,
    observed_at timestamptz NOT NULL,
    satellite text NOT NULL,
    viirs_count integer NOT NULL CHECK (viirs_count > 0),
    footprint_methods text[] NOT NULL,
    footprint geometry(MultiPolygon, 4326) NOT NULL CHECK (NOT ST_IsEmpty(footprint) AND ST_IsValid(footprint)),
    area_m2 double precision GENERATED ALWAYS AS (ST_Area(footprint::geography)) STORED,
    CHECK (area_m2 > 0),
    PRIMARY KEY (event_id, revision, pass_key),
    FOREIGN KEY (event_id, revision) REFERENCES fire_event_products (event_id, revision)
);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_event_pass_metrics, fire_event_products;
