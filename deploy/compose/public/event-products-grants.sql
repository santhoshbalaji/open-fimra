-- Run in fimra_public as the database owner after applying migration 00060.
GRANT SELECT (scan_m, track_m, day_night) ON detections TO fimra_public_events;
GRANT SELECT, INSERT ON fire_event_products, fire_event_pass_metrics TO fimra_public_events;
GRANT UPDATE (input_digest, coverage) ON fire_event_products TO fimra_public_events;
GRANT SELECT ON fire_event_products, fire_event_pass_metrics TO fimra_public_publisher;
