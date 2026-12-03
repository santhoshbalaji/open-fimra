-- +goose Up
SET LOCAL lock_timeout = '5s';

-- Public enrichment populates these tables only when a private version is
-- configured. There is no dependency on ref_admin in the agency schema.
CREATE TABLE fire_map_admin_versions (
    source_version text PRIMARY KEY,
    ready boolean NOT NULL DEFAULT false
);

CREATE TABLE fire_map_admin_days (
    source_version text NOT NULL REFERENCES fire_map_admin_versions ON DELETE CASCADE,
    day date NOT NULL,
    input_revisions text[],
    assignment_revision xid8,
    PRIMARY KEY (source_version, day)
);

CREATE TABLE fire_map_admin_assignments (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    source_version text NOT NULL REFERENCES fire_map_admin_versions ON DELETE CASCADE,
    state_lgd_code integer,
    state_name text,
    district_lgd_code integer,
    district_name text,
    PRIMARY KEY (detection_id, observed_at, source_version),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detections ON DELETE CASCADE
);
CREATE INDEX fire_map_admin_assignments_day ON fire_map_admin_assignments (source_version, observed_at);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_map_admin_assignments, fire_map_admin_days, fire_map_admin_versions;
