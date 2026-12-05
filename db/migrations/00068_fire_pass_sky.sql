-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE fire_pass_sky (
    pass_id text NOT NULL REFERENCES fire_passes (id) ON DELETE CASCADE,
    longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    method_version text NOT NULL,
    product text NOT NULL,
    local_at timestamptz NOT NULL,
    fire_granules text[] NOT NULL CHECK (cardinality(fire_granules) > 0),
    requested_at timestamptz NOT NULL DEFAULT now(),
    retry_at timestamptz DEFAULT now(),
    sky text NOT NULL DEFAULT 'unknown' CHECK (sky IN ('clear', 'cloudy', 'unknown')),
    evidence_key text,
    received_at timestamptz,
    PRIMARY KEY (pass_id, longitude, latitude, method_version),
    CHECK ((evidence_key IS NULL) = (received_at IS NULL)),
    CHECK (sky = 'unknown' OR evidence_key IS NOT NULL),
    CHECK (received_at IS NULL OR retry_at IS NULL)
);

CREATE INDEX fire_pass_sky_pending_idx ON fire_pass_sky (method_version, retry_at)
    WHERE retry_at IS NOT NULL;
CREATE INDEX fire_pass_sky_local_at_idx ON fire_pass_sky (method_version, local_at);

CREATE TABLE fire_pass_sky_validation (
    method_version text PRIMARY KEY,
    validated_at timestamptz NOT NULL DEFAULT now(),
    report jsonb NOT NULL CHECK (report->'passed' IS NOT DISTINCT FROM 'true'::jsonb)
);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_pass_sky_validation;
DROP TABLE fire_pass_sky;
