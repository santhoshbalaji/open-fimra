-- Run in fimra_public as the database owner after applying migration 00062.
GRANT CONNECT ON DATABASE fimra_public TO fimra_public_weather;
GRANT USAGE ON SCHEMA public TO fimra_public_weather;
GRANT SELECT (event_id, revision, pass_key, observed_at, footprint)
    ON fire_event_pass_metrics TO fimra_public_weather;
GRANT SELECT (event_id, revision), INSERT ON fire_event_weather TO fimra_public_weather;
GRANT SELECT ON fire_event_weather TO fimra_public_publisher;
