-- +goose Up
SET LOCAL lock_timeout = '5s';

-- The public outline is in WGS84. Retain the original metric union and
-- representative clock so a projection round trip cannot change a match.
ALTER TABLE fire_pass_clusters ADD COLUMN link_observed_at timestamptz,
    ADD COLUMN link_footprint bytea,
    ADD CHECK ((link_observed_at IS NULL) = (link_footprint IS NULL));
CREATE INDEX fire_pass_clusters_link_time_idx
    ON fire_pass_clusters (parameter_version, link_observed_at) WHERE sealed AND link_observed_at IS NOT NULL;

CREATE TABLE fire_link_input_days (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    day date NOT NULL,
    revision xid8 NOT NULL,
    PRIMARY KEY (parameter_version, day)
);

-- +goose StatementBegin
CREATE FUNCTION mark_fire_link_input_days() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT FROM changed_clusters WHERE sealed AND link_observed_at IS NOT NULL) THEN
        INSERT INTO fire_link_input_days AS current (parameter_version, day, revision)
        SELECT DISTINCT parameter_version, (link_observed_at AT TIME ZONE 'UTC')::date, pg_current_xact_id()
        FROM changed_clusters
        WHERE sealed AND link_observed_at IS NOT NULL
        ORDER BY 1, 2
        ON CONFLICT (parameter_version, day) DO UPDATE SET revision = excluded.revision
        WHERE current.revision <> excluded.revision;
    END IF;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER link_input_insert AFTER INSERT ON fire_pass_clusters
    REFERENCING NEW TABLE AS changed_clusters FOR EACH STATEMENT EXECUTE FUNCTION mark_fire_link_input_days();
CREATE TRIGGER link_input_delete AFTER DELETE ON fire_pass_clusters
    REFERENCING OLD TABLE AS changed_clusters FOR EACH STATEMENT EXECUTE FUNCTION mark_fire_link_input_days();

CREATE TABLE fire_provisional_groups (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    group_key text NOT NULL,
    first_observed_at timestamptz NOT NULL,
    last_observed_at timestamptz NOT NULL,
    pass_count integer NOT NULL,
    viirs_count integer NOT NULL,
    tree_cover_count integer NOT NULL,
    extent_m double precision NOT NULL,
    fixed_heat boolean NOT NULL,
    tier text NOT NULL CHECK (tier IN ('sighting', 'tracked', 'large', 'persistent_stationary_heat')),
    public_eligible boolean NOT NULL,
    PRIMARY KEY (parameter_version, group_key)
);

-- Retain the committed daily assignments even if the upstream worker replaces
-- their source rows. Corrections retract and replace the day on the next replay.
CREATE TABLE fire_provisional_cluster_links (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    day date NOT NULL,
    cluster_key text NOT NULL,
    pass_key text NOT NULL,
    observed_at timestamptz NOT NULL,
    group_key text NOT NULL,
    previous_cluster_key text,
    outcome text NOT NULL CHECK (outcome IN ('new', 'linked', 'ambiguous', 'same_pass_competition')),
    candidate_group_keys text[] NOT NULL,
    viirs_count integer NOT NULL,
    tree_cover_count integer NOT NULL,
    fixed_heat boolean NOT NULL,
    min_x double precision NOT NULL,
    min_y double precision NOT NULL,
    max_x double precision NOT NULL,
    max_y double precision NOT NULL,
    PRIMARY KEY (parameter_version, cluster_key),
    CHECK (day = (observed_at AT TIME ZONE 'UTC')::date)
);
CREATE INDEX fire_provisional_cluster_links_day_idx
    ON fire_provisional_cluster_links (parameter_version, day);
CREATE INDEX fire_provisional_cluster_links_group_idx
    ON fire_provisional_cluster_links (parameter_version, group_key);
CREATE INDEX fire_provisional_cluster_links_pass_idx
    ON fire_provisional_cluster_links (parameter_version, pass_key);

CREATE TABLE fire_provisional_coarse_links (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    day date NOT NULL,
    observation_key text NOT NULL,
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    instrument text NOT NULL CHECK (instrument IN ('MODIS', 'SLSTR', 'SEVIRI')),
    outcome text NOT NULL CHECK (outcome IN ('unmatched', 'attached', 'ambiguous')),
    group_key text,
    candidate_group_keys text[] NOT NULL,
    usable_footprint boolean NOT NULL,
    PRIMARY KEY (parameter_version, day, observation_key),
    CHECK ((outcome = 'attached') = (group_key IS NOT NULL))
);

CREATE TABLE fire_link_days (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    day date NOT NULL,
    viirs_revision xid8,
    needs_link boolean NOT NULL DEFAULT true,
    coarse_token text,
    PRIMARY KEY (parameter_version, day)
);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TRIGGER link_input_insert ON fire_pass_clusters;
DROP TRIGGER link_input_delete ON fire_pass_clusters;
DROP FUNCTION mark_fire_link_input_days();
DROP TABLE fire_link_days, fire_provisional_coarse_links, fire_provisional_cluster_links,
    fire_provisional_groups, fire_link_input_days;
DROP INDEX fire_pass_clusters_link_time_idx;
ALTER TABLE fire_pass_clusters DROP COLUMN link_observed_at, DROP COLUMN link_footprint;
