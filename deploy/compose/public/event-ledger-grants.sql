-- Run in fimra_public as the database owner after applying the event migration.
GRANT USAGE ON SCHEMA public TO fimra_public_events;

GRANT SELECT ON fire_tracking_parameters, fire_provisional_groups, fire_provisional_cluster_links,
    fire_provisional_coarse_links, fire_link_input_days, fire_link_days, fire_pass_clusters,
    fire_cluster_members, detection_links, fire_passes, fire_orbit_elements, fire_granule_receipts,
    detection_enrichment
    TO fimra_public_events;
GRANT SELECT (id, source, source_key, product, satellite, observed_at, ingested_at, workspace_id, raw, geom, frp_mw)
    ON detections TO fimra_public_events;
GRANT SELECT (id, fetched_at, finished_at, source, workspace_id, status, installation_poll, kind, product,
              window_start, window_end, coverage_key) ON ingest_runs TO fimra_public_events;

GRANT SELECT, INSERT ON fire_events, fire_event_footprints, fire_event_revisions, fire_event_lineage,
    fire_event_backfill_days TO fimra_public_events;
GRANT UPDATE (group_key, current_revision, merged_into, next_status_at, membership_key)
    ON fire_events TO fimra_public_events;
-- The worker refreshes a coverage revision in place as later passes go over.
GRANT UPDATE (sequence, recorded_at, summary, changed_fields, input_watermark)
    ON fire_event_revisions TO fimra_public_events;
GRANT SELECT, INSERT, DELETE ON fire_event_dirty_groups, fire_event_clusters, fire_event_members TO fimra_public_events;
GRANT UPDATE (ready_at, generation) ON fire_event_dirty_groups TO fimra_public_events;
