-- +goose Up
SET LOCAL lock_timeout = '5s';

-- A successful sparse read can have no detection row. Keep its native sensing
-- window and footprint without downloading a full fire mask.
CREATE TABLE fire_granule_receipts (
    source text NOT NULL CHECK (source IN ('noaa_nodd', 'cdse')),
    product text NOT NULL,
    object_key text NOT NULL,
    sensing_start timestamptz NOT NULL,
    sensing_end timestamptz NOT NULL CHECK (sensing_end > sensing_start),
    footprint geometry(Geometry, 4326) NOT NULL CHECK (GeometryType(footprint) IN ('POLYGON', 'MULTIPOLYGON')),
    has_fire boolean NOT NULL,
    received_at timestamptz NOT NULL,
    PRIMARY KEY (source, product, object_key)
);

CREATE INDEX fire_granule_receipts_time_idx
    ON fire_granule_receipts USING gist (tstzrange(sensing_start, sensing_end, '[)'));

CREATE TABLE fire_pass_deliveries (
    pass_id text NOT NULL REFERENCES fire_passes (id) ON DELETE CASCADE,
    source text NOT NULL,
    product text NOT NULL,
    due_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('received_with_fire', 'received_no_fire', 'pending', 'missed')),
    evidence_kind text CHECK (evidence_kind IN ('granule', 'detection', 'ingest_run')),
    evidence_key text,
    received_at timestamptz,
    PRIMARY KEY (pass_id, source, product),
    CHECK ((state IN ('received_with_fire', 'received_no_fire')) = (received_at IS NOT NULL)),
    CHECK ((received_at IS NULL) = (evidence_kind IS NULL)),
    CHECK ((received_at IS NULL) = (evidence_key IS NULL))
);

-- Restrict successful FIRMS runs by observation window without scanning the
-- full polling history for a day whose records were never fetched.
CREATE INDEX fire_pass_firms_runs_idx ON ingest_runs USING gist (tstzrange(window_start, window_end, '[]'))
    WHERE source = 'firms' AND workspace_id IS NULL AND status = 'succeeded'
      AND (installation_poll OR kind = 'backfill');

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP INDEX fire_pass_firms_runs_idx;
DROP TABLE fire_pass_deliveries;
DROP TABLE fire_granule_receipts;
