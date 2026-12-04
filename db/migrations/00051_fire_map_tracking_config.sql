-- +goose Up
SET LOCAL lock_timeout = '5s';

-- Calibration baselines are append-only. A new rule requires a new version.
CREATE TABLE fire_tracking_parameters (
    version text PRIMARY KEY CHECK (version ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
    parameters jsonb NOT NULL CHECK (jsonb_typeof(parameters) = 'object')
);

INSERT INTO fire_tracking_parameters VALUES ('reference-v1', '{
    "adjacency_gap_m": 100,
    "near_neighbor_seconds": 120,
    "geolocation_allowance_m": 400,
    "spread_m_per_hour": 300,
    "cap_radius_m": 3000,
    "maximum_gap_hours": 24,
    "coarse_match_margin_m": 400,
    "coarse_match_hours": 2,
    "meteosat_match_hours": 1.5,
    "sighting_min_passes": 1,
    "tracked_min_passes": 2,
    "large_min_passes": 3,
    "large_min_viirs": 8,
    "stationary_min_passes": 10,
    "stationary_max_extent_m": 2500,
    "public_min_tree_cover_share": 0.5
}');

-- +goose StatementBegin
CREATE FUNCTION fire_tracking_reject_parameter_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Fire tracking parameters are append-only. Insert a new version.';
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER fire_tracking_parameters_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON fire_tracking_parameters
    FOR EACH STATEMENT EXECUTE FUNCTION fire_tracking_reject_parameter_change();

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE fire_tracking_parameters;
DROP FUNCTION fire_tracking_reject_parameter_change();
