-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE fire_pass_clusters (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    cluster_key text NOT NULL CHECK (cluster_key ~ '^[0-9a-f]{64}$'),
    pass_key text NOT NULL,
    pass_id text REFERENCES fire_passes (id),
    pass_method text NOT NULL CHECK (pass_method IN ('inventory', 'granule', 'time')),
    satellite text NOT NULL,
    input_window tstzrange NOT NULL CHECK (NOT isempty(input_window)),
    footprint geometry(MultiPolygon, 4326) NOT NULL CHECK (NOT ST_IsEmpty(footprint) AND ST_IsValid(footprint)),
    centroid geometry(Point, 4326) NOT NULL CHECK (NOT ST_IsEmpty(centroid)),
    viirs_count integer NOT NULL CHECK (viirs_count > 0),
    footprint_methods text[] NOT NULL,
    frp_by_sensor jsonb NOT NULL CHECK (jsonb_typeof(frp_by_sensor) = 'object'),
    tree_cover jsonb NOT NULL CHECK (jsonb_typeof(tree_cover) = 'object'),
    fixed_heat boolean NOT NULL,
    state_lgd_code integer,
    state_name text,
    district_lgd_code integer,
    district_name text,
    sealed boolean NOT NULL,
    PRIMARY KEY (parameter_version, cluster_key),
    CHECK ((pass_method = 'inventory') = (pass_id IS NOT NULL)),
    CHECK (pass_id IS NULL OR pass_key = pass_id)
);

CREATE INDEX fire_pass_clusters_pass_idx ON fire_pass_clusters (parameter_version, pass_key);
CREATE INDEX fire_pass_clusters_window_idx ON fire_pass_clusters USING gist (input_window);

CREATE TABLE fire_cluster_members (
    parameter_version text NOT NULL,
    cluster_key text NOT NULL,
    root_id bigint NOT NULL,
    root_observed_at timestamptz NOT NULL,
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    PRIMARY KEY (parameter_version, root_id, root_observed_at),
    UNIQUE (parameter_version, detection_id, observed_at),
    FOREIGN KEY (parameter_version, cluster_key) REFERENCES fire_pass_clusters ON DELETE CASCADE,
    FOREIGN KEY (root_id, root_observed_at) REFERENCES detections ON DELETE CASCADE,
    FOREIGN KEY (detection_id, observed_at) REFERENCES detections ON DELETE CASCADE
);

CREATE INDEX fire_cluster_members_cluster_idx ON fire_cluster_members (parameter_version, cluster_key);
CREATE INDEX fire_cluster_members_root_idx ON fire_cluster_members (root_id, root_observed_at);
CREATE INDEX fire_cluster_members_detection_idx ON fire_cluster_members (detection_id, observed_at);

-- A day is acknowledged in the same transaction as its full-pass outputs.
CREATE TABLE fire_cluster_days (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    day date NOT NULL,
    input_token text NOT NULL CHECK (input_token ~ '^[0-9a-f]{64}$'),
    next_seal_at timestamptz,
    PRIMARY KEY (parameter_version, day)
);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_cluster_days, fire_cluster_members, fire_pass_clusters;
