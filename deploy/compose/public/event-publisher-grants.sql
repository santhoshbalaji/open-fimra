-- Apply as the database owner after the authoritative event ledger migration.
GRANT SELECT (event_id, current_revision, merged_into, parameter_version)
    ON fire_events TO fimra_public_publisher;
GRANT SELECT (event_id, revision, sequence, reason, summary, footprint_key)
    ON fire_event_revisions TO fimra_public_publisher;
GRANT SELECT (footprint_key, footprint) ON fire_event_footprints TO fimra_public_publisher;
