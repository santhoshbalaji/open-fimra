-- Run as the database owner after loading the administrative reference.
-- The outlook publisher intersects private units with model cells on the server.
GRANT SELECT (geom) ON ref_admin.units TO fimra_public_publisher;
