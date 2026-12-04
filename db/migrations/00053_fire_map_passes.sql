-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE fire_orbit_elements (
    norad_id integer NOT NULL,
    epoch timestamptz NOT NULL,
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    omm jsonb NOT NULL CHECK (jsonb_typeof(omm) = 'object'),
    source text NOT NULL CHECK (source IN ('celestrak-gp', 'celestrak-archive')),
    ingested_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (norad_id, epoch, digest)
);

-- Persist the polling budget independently of a process or container restart.
CREATE TABLE fire_orbit_gp_cache (
    norad_id integer PRIMARY KEY,
    next_attempt_at timestamptz NOT NULL
);

CREATE TABLE fire_passes (
    id text PRIMARY KEY,
    norad_id integer NOT NULL,
    satellite text NOT NULL,
    instrument text NOT NULL CHECK (instrument IN ('VIIRS', 'MODIS', 'SLSTR')),
    orbit_number integer NOT NULL,
    ascending_node timestamptz NOT NULL,
    pass_start timestamptz NOT NULL,
    pass_end timestamptz NOT NULL,
    bounds geometry(Polygon, 4326) NOT NULL,
    element_epoch timestamptz NOT NULL,
    element_digest text NOT NULL,
    element_age_hours double precision NOT NULL CHECK (element_age_hours BETWEEN 0 AND 168),
    confidence text NOT NULL CHECK (confidence IN ('fresh', 'stale')),
    model text NOT NULL,
    in_region boolean NOT NULL DEFAULT true,
    UNIQUE (norad_id, orbit_number),
    FOREIGN KEY (norad_id, element_epoch, element_digest)
        REFERENCES fire_orbit_elements (norad_id, epoch, digest),
    CHECK (ascending_node <= pass_start AND pass_start < pass_end),
    CHECK (id = satellite || '|' || instrument || '|orbit|' || orbit_number::text)
);

CREATE INDEX fire_passes_time_idx
    ON fire_passes USING gist (tstzrange(pass_start, pass_end, '[)')) WHERE in_region;
CREATE INDEX fire_passes_bounds_idx
    ON fire_passes USING gist (bounds) WHERE in_region;

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_passes;
DROP TABLE fire_orbit_gp_cache;
DROP TABLE fire_orbit_elements;
