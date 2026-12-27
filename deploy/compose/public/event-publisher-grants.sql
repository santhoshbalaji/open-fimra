-- Apply as the database owner after the authoritative event ledger migration.
GRANT SELECT (event_id, current_revision, merged_into, parameter_version)
    ON fire_events TO fimra_public_publisher;
GRANT SELECT (event_id, revision, sequence, reason, summary, footprint_key, recorded_at, input_watermark)
    ON fire_event_revisions TO fimra_public_publisher;
GRANT SELECT (footprint_key, footprint) ON fire_event_footprints TO fimra_public_publisher;
GRANT SELECT (predecessor_id, predecessor_revision, successor_id, relation)
    ON fire_event_lineage TO fimra_public_publisher;
GRANT SELECT (event_id, detection_id, observed_at) ON fire_event_members TO fimra_public_publisher;
-- The rule for large fires counts the hotspots of each pass.
GRANT SELECT (parameter_version, cluster_key, event_id) ON fire_event_clusters TO fimra_public_publisher;
GRANT SELECT (parameter_version, cluster_key, viirs_count) ON fire_pass_clusters TO fimra_public_publisher;
GRANT SELECT (parameter_version, cluster_key, day, viirs_count) ON fire_provisional_cluster_links TO fimra_public_publisher;
GRANT SELECT ON fire_tracking_parameters TO fimra_public_publisher;
GRANT SELECT ON fire_event_products, fire_event_pass_metrics TO fimra_public_publisher;
GRANT SELECT (event_id, revision, summary) ON fire_event_weather, fire_event_era5_weather TO fimra_public_publisher;
GRANT SELECT ON fire_event_publication_changes, fire_context_publication_changes TO fimra_public_publisher;
GRANT SELECT ON fire_publication_marker_retention TO fimra_public_publisher;
GRANT EXECUTE ON FUNCTION prune_fire_publication_markers(xid8) TO fimra_public_publisher;
