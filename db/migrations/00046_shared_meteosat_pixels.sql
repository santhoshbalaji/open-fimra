-- +goose Up
SET LOCAL lock_timeout = '5s';
SET LOCAL jit = off;
SELECT pg_advisory_xact_lock(hashtext('open-fimra:detection-ingest'));

CREATE TABLE IF NOT EXISTS lsasaf_footprints (
    detection_id bigint NOT NULL,
    slot timestamptz NOT NULL,
    line smallint NOT NULL,
    pixel smallint NOT NULL,
    footprint geometry(Polygon, 4326) NOT NULL,
    PRIMARY KEY (detection_id, slot),
    UNIQUE (slot, line, pixel),
    FOREIGN KEY (detection_id, slot) REFERENCES detections ON DELETE CASCADE
);

-- Keep the old identities and provenance for historical references to a
-- workspace's copy. Audit and workflow events can retain their original text.
CREATE TABLE IF NOT EXISTS lsasaf_legacy_detections (
    legacy_id bigint PRIMARY KEY,
    slot timestamptz NOT NULL,
    detection_id bigint NOT NULL,
    workspace_id uuid NOT NULL,
    source_key text NOT NULL,
    ingest_run_id bigint,
    ingested_at timestamptz NOT NULL,
    -- Retain source payloads that differ if a file was revised between polls.
    original_payload jsonb,
    FOREIGN KEY (detection_id, slot) REFERENCES detections ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS lsasaf_legacy_detection_idx
    ON lsasaf_legacy_detections (detection_id, slot);

-- Use the same write path for the legacy scan payloads and subsequent polls.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION store_lsasaf_pixels(
    scan_slot timestamptz, records jsonb, run_id bigint, coverage geometry DEFAULT NULL
) RETURNS TABLE(fetched integer, inserted integer) LANGUAGE sql AS $$
    WITH input AS MATERIALIZED (
        SELECT DISTINCT ON (r.source_key) r.*, ST_SetSRID(ST_GeomFromGeoJSON(r.footprint), 4326) AS cell
        FROM jsonb_to_recordset(records) AS r(
            source_key text, satellite text, instrument text, longitude float8, latitude float8,
            scan_m real, track_m real, brightness_k real, frp_mw real, confidence text, raw jsonb,
            line smallint, pixel smallint, footprint jsonb)
        WHERE coverage IS NULL OR ST_Intersects(coverage, ST_SetSRID(ST_GeomFromGeoJSON(r.footprint), 4326))
        ORDER BY r.source_key
    ), added AS (
        INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom,
                                scan_m, track_m, brightness_k, frp_mw, confidence, raw, ingest_run_id)
        SELECT 'lsasaf', 'SEVIRI_IODC_FRP', source_key, satellite, instrument, scan_slot,
               ST_SetSRID(ST_Point(longitude, latitude), 4326),
               scan_m, track_m, brightness_k, frp_mw, NULLIF(confidence, ''), raw, run_id
        FROM input ON CONFLICT (source, source_key, observed_at) DO NOTHING
        RETURNING id, source_key
    ), resolved AS (
        SELECT id, source_key FROM added
        UNION ALL
        SELECT d.id, d.source_key FROM input i JOIN detections d USING (source_key)
        WHERE d.source = 'lsasaf' AND d.observed_at = scan_slot
    ), footprints AS (
        INSERT INTO lsasaf_footprints (detection_id, slot, line, pixel, footprint)
        SELECT d.id, scan_slot, i.line, i.pixel, i.cell FROM input i JOIN resolved d USING (source_key)
        ON CONFLICT (detection_id, slot) DO NOTHING
    )
    SELECT (SELECT count(*)::int FROM input), (SELECT count(*)::int FROM added);
$$;
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
DECLARE
    batch bigint[];
    last_id bigint := 0;
    scan record;
    provenance_columns constant text[] := '{id,observed_at,workspace_id,source_key,ingest_run_id,ingested_at}';
BEGIN
    IF to_regclass('lsasaf_workspace_pixels') IS NOT NULL THEN
        RETURN;
    END IF;

    -- Serialize scan writers from the preceding release while migrating.
    LOCK TABLE lsasaf_feed_scans IN SHARE ROW EXCLUSIVE MODE;

    CREATE TEMP TABLE lsasaf_merge ON COMMIT DROP AS
    WITH legacy AS MATERIALIZED (
        SELECT id, observed_at, workspace_id, substr(source_key, length(workspace_id::text) + 2) AS shared_key
        FROM detections
        WHERE source = 'lsasaf' AND workspace_id IS NOT NULL
          AND starts_with(source_key, workspace_id::text || ':')
    )
    SELECT l.*, COALESCE(d.id, min(l.id) OVER (PARTITION BY l.observed_at, l.shared_key)) AS shared_id
    FROM legacy l LEFT JOIN detections d ON (d.source, d.source_key, d.observed_at) =
        ('lsasaf', l.shared_key, l.observed_at) AND d.workspace_id IS NULL;
    CREATE INDEX ON lsasaf_merge (shared_id);
    CREATE UNIQUE INDEX ON lsasaf_merge (id, observed_at);
    ANALYZE lsasaf_merge;

    IF EXISTS (
        SELECT FROM detections d LEFT JOIN lsasaf_merge m ON (m.id, m.observed_at) = (d.id, d.observed_at)
        WHERE d.source = 'lsasaf' AND d.workspace_id IS NOT NULL AND m.id IS NULL
    ) THEN
        RAISE EXCEPTION 'Found an unrecognized workspace-scoped LSA SAF source key';
    END IF;

    -- The detector has always produced one match per original workspace.
    -- Refuse to cascade-delete any out-of-scope match if that invariant fails.
    IF EXISTS (
        SELECT FROM detection_matches m JOIN lsasaf_merge k ON (k.id, k.observed_at) = (m.detection_id, m.observed_at)
        WHERE m.workspace_id <> k.workspace_id
    ) THEN
        RAISE EXCEPTION 'Found an LSA SAF workspace copy matched outside its original workspace';
    END IF;

    IF EXISTS (SELECT FROM lsasaf_merge WHERE id <> shared_id) THEN
        ALTER TABLE export_rows DISABLE TRIGGER export_rows_no_update;
    END IF;
    LOOP
        SELECT array_agg(shared_id ORDER BY shared_id) INTO batch FROM (
            SELECT DISTINCT shared_id FROM lsasaf_merge
            WHERE shared_id > last_id ORDER BY shared_id LIMIT 1000
        ) next;
        EXIT WHEN batch IS NULL;
        last_id := batch[cardinality(batch)];

        INSERT INTO lsasaf_legacy_detections
            (legacy_id, slot, detection_id, workspace_id, source_key, ingest_run_id, ingested_at, original_payload)
        SELECT d.id, d.observed_at, k.shared_id, d.workspace_id, d.source_key, d.ingest_run_id, d.ingested_at,
               NULLIF(to_jsonb(d) - provenance_columns, to_jsonb(shared) - provenance_columns)
        FROM lsasaf_merge k JOIN detections d USING (id, observed_at)
        JOIN detections shared ON (shared.id, shared.observed_at) = (k.shared_id, k.observed_at)
        WHERE k.shared_id = ANY(batch);

        -- The row and column are present in every provider-native key, even
        -- for an excluded hit with no watch case.
        INSERT INTO lsasaf_footprints (detection_id, slot, line, pixel, footprint)
        SELECT DISTINCT ON (k.shared_id, p.slot) k.shared_id, p.slot,
               split_part(k.shared_key, ':', 4)::smallint,
               split_part(k.shared_key, ':', 5)::smallint, p.footprint
        FROM lsasaf_merge k JOIN lsasaf_pixels p ON (p.workspace_id, p.detection_id, p.slot) =
            (k.workspace_id, k.id, k.observed_at)
        WHERE k.shared_id = ANY(batch) ORDER BY k.shared_id, p.slot, k.id
        ON CONFLICT (detection_id, slot) DO NOTHING;

        IF EXISTS (
            SELECT FROM lsasaf_merge k
            JOIN lsasaf_pixels p ON (p.workspace_id, p.detection_id, p.slot) = (k.workspace_id, k.id, k.observed_at)
            JOIN lsasaf_footprints f ON (f.detection_id, f.slot) = (k.shared_id, p.slot)
            WHERE k.shared_id = ANY(batch) AND NOT ST_Equals(f.footprint, p.footprint)
        ) THEN
            RAISE EXCEPTION 'LSA SAF copies disagree on a footprint for the same slot and pixel';
        END IF;

        INSERT INTO detection_matches (workspace_id, detection_id, observed_at, forest_class, forest_distance_m,
            forest_feature_id, unit_paths, hierarchy, attributes, triage_reason, layer_version_ids,
            matched_at, hierarchy_unit_paths, beat_paths, boundary_snapshot)
        SELECT m.workspace_id, k.shared_id, m.observed_at, m.forest_class, m.forest_distance_m,
            m.forest_feature_id, m.unit_paths, m.hierarchy, m.attributes, m.triage_reason, m.layer_version_ids,
            m.matched_at, m.hierarchy_unit_paths, m.beat_paths, m.boundary_snapshot
        FROM lsasaf_merge k JOIN detection_matches m ON (m.workspace_id, m.detection_id, m.observed_at) =
            (k.workspace_id, k.id, k.observed_at)
        WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id;

        UPDATE lsasaf_pixels p SET detection_id = k.shared_id
        FROM lsasaf_merge k WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (p.workspace_id, p.detection_id, p.slot) = (k.workspace_id, k.id, k.observed_at);
        UPDATE alerts a SET detection_id = k.shared_id
        FROM lsasaf_merge k WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (a.workspace_id, a.detection_id, a.observed_at) = (k.workspace_id, k.id, k.observed_at);
        UPDATE export_rows e SET detection_id = k.shared_id
        FROM lsasaf_merge k WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (e.workspace_id, e.detection_id, e.observed_at) = (k.workspace_id, k.id, k.observed_at);

        UPDATE detection_links l SET primary_id = k.shared_id
        FROM lsasaf_merge k WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (l.primary_id, l.primary_observed_at) = (k.id, k.observed_at);
        UPDATE detection_links l SET detection_id = k.shared_id
        FROM lsasaf_merge k WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (l.detection_id, l.observed_at) = (k.id, k.observed_at);

        DELETE FROM detection_matches m USING lsasaf_merge k
        WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (m.workspace_id, m.detection_id, m.observed_at) = (k.workspace_id, k.id, k.observed_at);
        DELETE FROM detections d USING lsasaf_merge k
        WHERE k.shared_id = ANY(batch) AND k.id <> k.shared_id
          AND (d.id, d.observed_at) = (k.id, k.observed_at);
        UPDATE detections d SET source_key = k.shared_key, workspace_id = NULL
        FROM lsasaf_merge k WHERE k.shared_id = ANY(batch) AND k.id = k.shared_id
          AND (d.id, d.observed_at) = (k.id, k.observed_at);
    END LOOP;
    IF EXISTS (SELECT FROM lsasaf_merge WHERE id <> shared_id) THEN
        ALTER TABLE export_rows ENABLE TRIGGER export_rows_no_update;
    END IF;

    -- Normalize every stored v45 scan, including pixels with no workspace.
    FOR scan IN SELECT slot, pixels, ingest_run_id FROM lsasaf_feed_scans
                WHERE validated_at IS NOT NULL AND pixels <> '[]' ORDER BY slot
    LOOP
        PERFORM ensure_detection_partition((scan.slot AT TIME ZONE 'UTC')::date);
        PERFORM store_lsasaf_pixels(scan.slot, scan.pixels, scan.ingest_run_id);
    END LOOP;

    ALTER TABLE lsasaf_feed_scans DROP COLUMN pixels;
    ALTER TABLE lsasaf_feed_scans ADD CONSTRAINT lsasaf_feed_scans_validated_coverage
        CHECK ((validated_at IS NULL) = (cardinality(coverage_keys) = 0));
    ALTER TABLE lsasaf_pixels DROP COLUMN footprint;
    ALTER TABLE lsasaf_pixels RENAME TO lsasaf_workspace_pixels;
    ALTER TABLE lsasaf_workspace_pixels ADD FOREIGN KEY (detection_id, slot) REFERENCES lsasaf_footprints ON DELETE CASCADE;

    -- Existing agency readers and alert triggers still read a workspace hit
    -- with its polygon. The geometry in that result is now installation-wide.
    CREATE VIEW lsasaf_pixels AS
    SELECT p.workspace_id, p.detection_id, p.slot, p.case_id, f.footprint
    FROM lsasaf_workspace_pixels p JOIN lsasaf_footprints f USING (detection_id, slot);
END;
$$;
-- +goose StatementEnd

-- +goose Down
SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtext('open-fimra:detection-ingest'));

-- An empty installation can roll back. Once pixels have been shared, restore
-- a version 45 backup for rollback: new shared rows can have no owning workspace,
-- and a downgrade cannot recreate the historical copies and references.
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT FROM lsasaf_footprints) OR EXISTS (SELECT FROM lsasaf_legacy_detections) THEN
        RAISE EXCEPTION 'Migration 46 contains shared Meteosat data; restore a version 45 backup to roll back';
    END IF;
END;
$$;
-- +goose StatementEnd

DROP VIEW lsasaf_pixels;
ALTER TABLE lsasaf_workspace_pixels DROP CONSTRAINT lsasaf_workspace_pixels_detection_id_slot_fkey;
ALTER TABLE lsasaf_workspace_pixels RENAME TO lsasaf_pixels;
ALTER TABLE lsasaf_pixels ADD COLUMN footprint geometry(Polygon, 4326) NOT NULL;
CREATE INDEX lsasaf_pixels_footprint_idx ON lsasaf_pixels USING gist (footprint);
ALTER TABLE lsasaf_feed_scans DROP CONSTRAINT lsasaf_feed_scans_validated_coverage;
ALTER TABLE lsasaf_feed_scans ADD COLUMN pixels jsonb;
UPDATE lsasaf_feed_scans SET pixels = '[]' WHERE validated_at IS NOT NULL;
ALTER TABLE lsasaf_feed_scans ADD CHECK ((validated_at IS NULL AND pixels IS NULL AND cardinality(coverage_keys) = 0)
    OR (validated_at IS NOT NULL AND pixels IS NOT NULL AND cardinality(coverage_keys) > 0));
DROP FUNCTION store_lsasaf_pixels(timestamptz, jsonb, bigint, geometry);
DROP TABLE lsasaf_legacy_detections, lsasaf_footprints;
