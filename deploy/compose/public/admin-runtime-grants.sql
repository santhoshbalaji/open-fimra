-- Run in fimra_public as the database owner after loading the reference.
GRANT USAGE ON SCHEMA public, ref_admin TO fimra_public_publisher, fimra_public_enrichment;

GRANT SELECT ON workspaces, detections, detection_links, detection_enrichment,
    fire_map_thresholds, fire_map_threshold_setting, fixed_heat_sites, fire_map_publish_days,
    fire_map_admin_versions, fire_map_admin_days, fire_map_admin_assignments
    TO fimra_public_publisher;
-- Table grants include the versioned GHSL settlement band added by migration 00073.
GRANT SELECT ON ingest_runs, detection_footprint_context TO fimra_public_publisher;
-- Recurrence masks observations in current persistent stationary heat events.
GRANT SELECT (event_id, current_revision, merged_into) ON fire_events TO fimra_public_publisher, fimra_public_enrichment;
GRANT SELECT (event_id, revision, summary) ON fire_event_revisions TO fimra_public_publisher, fimra_public_enrichment;
GRANT SELECT (event_id, root_id, root_at) ON fire_event_members TO fimra_public_publisher;
GRANT SELECT (event_id, detection_id, observed_at) ON fire_event_members TO fimra_public_enrichment;
GRANT SELECT (source_version, level, lgd_code, name, state_lgd_code) ON ref_admin.units
    TO fimra_public_publisher;

GRANT SELECT ON detections, detection_links, lsasaf_footprints TO fimra_public_enrichment;
GRANT SELECT, INSERT, UPDATE ON detection_enrichment, fire_map_thresholds, fire_map_threshold_setting,
    fixed_heat_sites, fire_map_publish_days, fire_map_admin_versions, fire_map_admin_days
    TO fimra_public_enrichment;
GRANT SELECT, UPDATE ON detection_enrichment_bootstrap TO fimra_public_enrichment;
GRANT SELECT, INSERT ON fire_map_admin_assignments TO fimra_public_enrichment;
GRANT SELECT, INSERT, UPDATE ON detection_footprint_context TO fimra_public_enrichment;
GRANT SELECT, INSERT, UPDATE, DELETE ON detection_footprint_context_pending TO fimra_public_enrichment;

GRANT EXECUTE ON FUNCTION ref_admin.has_version(text) TO fimra_public_publisher, fimra_public_enrichment;
GRANT EXECUTE ON FUNCTION ref_admin.assign_point(text, double precision[], double precision[])
    TO fimra_public_enrichment;
