DO $$
DECLARE
    name text;
    actual jsonb;
BEGIN
    FOR name IN SELECT table_name FROM migration46_baseline LOOP
        EXECUTE format('SELECT jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM %I r', name) INTO actual;
        IF actual IS DISTINCT FROM (SELECT rows FROM migration46_baseline WHERE table_name = name) THEN
            RAISE EXCEPTION 'migration 46 changed the agency history in %', name;
        END IF;
    END LOOP;

    IF (SELECT count(*) FROM detections WHERE source = 'lsasaf') <> 4
        OR (SELECT count(*) FROM lsasaf_footprints) <> 4
        OR (SELECT count(*) FROM lsasaf_legacy_detections) <> 5
        OR (SELECT count(*) FROM lsasaf_legacy_detections
            WHERE original_payload #>> '{raw,fixtureRevision}' = 'later publication') <> 1
        OR (SELECT jsonb_agg(row ORDER BY row) FROM migration46_feed_metadata) IS DISTINCT FROM
           (SELECT jsonb_agg(to_jsonb(s) ORDER BY to_jsonb(s)) FROM lsasaf_feed_scans s)
        OR EXISTS (SELECT FROM detections WHERE source = 'lsasaf' AND workspace_id IS NOT NULL)
        OR EXISTS (
            SELECT FROM migration_expected_ids i
            LEFT JOIN lsasaf_legacy_detections l USING (legacy_id, slot, workspace_id, source_key, detection_id)
            WHERE l.legacy_id IS NULL
        )
        OR EXISTS (
            SELECT FROM migration_pixel_input p LEFT JOIN detections d
                ON (d.source, d.source_key, d.observed_at) = ('lsasaf', p.source_key, p.slot)
            LEFT JOIN lsasaf_footprints f ON (f.detection_id, f.slot, f.line, f.pixel) = (d.id, p.slot, p.line, p.pixel)
            WHERE f.detection_id IS NULL OR NOT ST_Equals(f.footprint, p.footprint) OR NOT ST_Equals(d.geom, p.geom)
        )
        OR EXISTS (SELECT FROM lsasaf_workspace_pixels p JOIN lsasaf_footprints f USING (detection_id, slot) WHERE f.pixel = 44)
        OR EXISTS (
            SELECT FROM migration_expected_ids i JOIN detections d ON (d.id, d.observed_at) = (i.legacy_id, i.slot)
            WHERE i.legacy_id <> i.detection_id
        )
    THEN
        RAISE EXCEPTION 'migration 46 did not merge two duplicate detections and store the coverage-only pixel';
    END IF;
END $$;
