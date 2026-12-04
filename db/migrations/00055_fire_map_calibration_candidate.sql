-- +goose Up
SET LOCAL lock_timeout = '5s';

-- Register an offline calibration candidate for later validation.
INSERT INTO fire_tracking_parameters (version, parameters)
VALUES ('calibration-v1', '{
    "adjacency_gap_m": 100,
    "near_neighbor_seconds": 120,
    "geolocation_allowance_m": 400,
    "spread_m_per_hour": 300,
    "cap_radius_m": 3000,
    "maximum_gap_hours": 24,
    "coarse_match_margin_m": 200,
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

-- +goose Down
SET LOCAL lock_timeout = '5s';

LOCK TABLE fire_tracking_parameters IN ACCESS EXCLUSIVE MODE;
ALTER TABLE fire_tracking_parameters DISABLE TRIGGER fire_tracking_parameters_append_only;
DELETE FROM fire_tracking_parameters WHERE version = 'calibration-v1';
ALTER TABLE fire_tracking_parameters ENABLE TRIGGER fire_tracking_parameters_append_only;
