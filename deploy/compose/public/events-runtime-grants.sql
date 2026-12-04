-- Run in fimra_public as the database owner after applying the cluster migration.
GRANT USAGE ON SCHEMA public TO fimra_public_clusters;

GRANT SELECT ON detections, detection_links, detection_enrichment,
    fire_map_thresholds, fire_map_threshold_setting, fixed_heat_sites, fire_map_publish_days,
    fire_map_admin_versions, fire_map_admin_days, fire_map_admin_assignments,
    fire_tracking_parameters, fire_passes, fire_pass_deliveries
    TO fimra_public_clusters;

GRANT SELECT, INSERT, DELETE ON fire_pass_clusters, fire_cluster_members TO fimra_public_clusters;
GRANT SELECT, INSERT, UPDATE ON fire_cluster_days TO fimra_public_clusters;
