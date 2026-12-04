-- Run as the public database owner after applying migration 00066.
GRANT SELECT, INSERT, DELETE ON fire_event_meteosat_members TO fimra_public_events;
