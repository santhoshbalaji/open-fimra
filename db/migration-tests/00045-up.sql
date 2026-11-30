DO $$
BEGIN
    IF EXISTS (SELECT FROM ingest_runs WHERE installation_poll)
        OR EXISTS (SELECT FROM detection_match_runs)
        OR EXISTS (SELECT FROM lsasaf_feed_scans)
        OR EXISTS (SELECT FROM installation_feed_health)
    THEN
        RAISE EXCEPTION 'legacy runs or footprints were incorrectly relabelled as new';
    END IF;

    IF NOT EXISTS (
        SELECT FROM installation_settings_secrets i
        JOIN workspace_settings_secrets s ON (i.seal_context, i.name) = (s.workspace_id::text, s.name)
        JOIN workspaces w ON w.id = s.workspace_id
        WHERE w.slug = 'migration-2' AND (i.key_id, i.nonce, i.ciphertext) = (s.key_id, s.nonce, s.ciphertext)
    ) THEN
        RAISE EXCEPTION 'the adopted FIRMS ciphertext or its original sealing context changed';
    END IF;
END $$;
