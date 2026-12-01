-- +goose Up
SET LOCAL lock_timeout = '5s';

-- A publisher can compare revisions in a repeatable-read snapshot without
-- acknowledging work in PostgreSQL. Keep separate rows for each writer.
CREATE TABLE fire_map_publish_days (
    day date NOT NULL,
    relation text NOT NULL,
    revision xid8 NOT NULL,
    PRIMARY KEY (day, relation)
);

-- +goose StatementBegin
CREATE FUNCTION mark_fire_map_publish_days() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    records text := '';
    revisions text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        records := 'SELECT observed_at FROM before_rows';
        IF TG_TABLE_NAME = 'detection_links' THEN
            records := records || ' UNION ALL SELECT primary_observed_at FROM before_rows';
        END IF;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF records <> '' THEN records := records || ' UNION ALL '; END IF;
        records := records || 'SELECT observed_at FROM after_rows';
        IF TG_TABLE_NAME = 'detection_links' THEN
            records := records || ' UNION ALL SELECT primary_observed_at FROM after_rows';
        END IF;
    END IF;
    -- Links across UTC midnight can span up to two minutes.
    revisions := format($sql$
        INSERT INTO fire_map_publish_days AS current (day, relation, revision)
        SELECT DISTINCT ((observed_at + shift) AT TIME ZONE 'UTC')::date,
                        %L, pg_current_xact_id()
        FROM (%s) records
        CROSS JOIN (VALUES (interval '-2 minutes'), (interval '2 minutes')) AS offsets(shift)
        ORDER BY 1
        ON CONFLICT (day, relation) DO UPDATE SET revision = excluded.revision
        WHERE current.revision <> excluded.revision
    $sql$, TG_TABLE_NAME, records);
    EXECUTE revisions;
    RETURN NULL;
END;
$$;

DO $$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['detections', 'detection_enrichment', 'detection_links'] LOOP
        -- New enrichment placeholders are queued by the detections insert.
        IF relation <> 'detection_enrichment' THEN
            EXECUTE format('CREATE TRIGGER publish_insert AFTER INSERT ON %I
                REFERENCING NEW TABLE AS after_rows FOR EACH STATEMENT
                EXECUTE FUNCTION mark_fire_map_publish_days()', relation);
        END IF;
        EXECUTE format('CREATE TRIGGER publish_update AFTER UPDATE ON %I
            REFERENCING OLD TABLE AS before_rows NEW TABLE AS after_rows FOR EACH STATEMENT
            EXECUTE FUNCTION mark_fire_map_publish_days()', relation);
        EXECUTE format('CREATE TRIGGER publish_delete AFTER DELETE ON %I
            REFERENCING OLD TABLE AS before_rows FOR EACH STATEMENT
            EXECUTE FUNCTION mark_fire_map_publish_days()', relation);
    END LOOP;
END;
$$;
-- +goose StatementEnd

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TRIGGER publish_insert ON detections;
DROP TRIGGER publish_update ON detections;
DROP TRIGGER publish_delete ON detections;
DROP TRIGGER publish_update ON detection_enrichment;
DROP TRIGGER publish_delete ON detection_enrichment;
DROP TRIGGER publish_insert ON detection_links;
DROP TRIGGER publish_update ON detection_links;
DROP TRIGGER publish_delete ON detection_links;
DROP FUNCTION mark_fire_map_publish_days();
DROP TABLE fire_map_publish_days;
