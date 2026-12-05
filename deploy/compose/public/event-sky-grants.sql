-- Run in fimra_public as the database owner after applying migration 00068.
GRANT SELECT, INSERT, UPDATE ON fire_pass_sky TO fimra_public_events;
GRANT SELECT, INSERT, UPDATE ON fire_pass_sky_validation TO fimra_public_events;
