-- +goose Up
SET LOCAL lock_timeout = '5s';

-- Only post-migration writes need markers. Keep the last writer per input,
-- including deletions, so each publisher can resume from its own snapshot.
CREATE TABLE fire_event_publication_changes (
    event_id text PRIMARY KEY,
    writer xid8 NOT NULL
);
CREATE INDEX fire_event_publication_changes_writer_idx ON fire_event_publication_changes (writer);

CREATE TABLE fire_context_publication_changes (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    reference_version text NOT NULL,
    writer xid8 NOT NULL,
    PRIMARY KEY (detection_id, observed_at, reference_version)
);
CREATE INDEX fire_context_publication_changes_writer_idx ON fire_context_publication_changes (writer);
CREATE INDEX fire_context_publication_changes_version_idx
    ON fire_context_publication_changes (reference_version, writer);

-- +goose StatementBegin
CREATE FUNCTION mark_fire_event_publication_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    INSERT INTO public.fire_event_publication_changes AS change (event_id, writer)
    VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD.event_id ELSE NEW.event_id END, pg_current_xact_id())
    ON CONFLICT (event_id) DO UPDATE SET writer = EXCLUDED.writer
        WHERE change.writer <> EXCLUDED.writer;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER fire_event_publication_identity
    AFTER INSERT OR DELETE ON fire_events
    FOR EACH ROW EXECUTE FUNCTION mark_fire_event_publication_change();
CREATE TRIGGER fire_event_publication_revision
    AFTER UPDATE OF current_revision, merged_into ON fire_events
    FOR EACH ROW WHEN ((OLD.current_revision, OLD.merged_into) IS DISTINCT FROM (NEW.current_revision, NEW.merged_into))
    EXECUTE FUNCTION mark_fire_event_publication_change();
CREATE TRIGGER fire_event_publication_products
    AFTER INSERT OR UPDATE OR DELETE ON fire_event_products
    FOR EACH ROW EXECUTE FUNCTION mark_fire_event_publication_change();
CREATE TRIGGER fire_event_publication_weather
    AFTER INSERT OR UPDATE OR DELETE ON fire_event_weather
    FOR EACH ROW EXECUTE FUNCTION mark_fire_event_publication_change();
CREATE TRIGGER fire_event_publication_era5
    AFTER INSERT OR UPDATE OR DELETE ON fire_event_era5_weather
    FOR EACH ROW EXECUTE FUNCTION mark_fire_event_publication_change();

-- Resolve detections to current members in the publisher's snapshot. A
-- context job can finish while the ledger is still assigning membership.
-- +goose StatementBegin
CREATE FUNCTION mark_fire_context_publication_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    INSERT INTO public.fire_context_publication_changes AS change (detection_id, observed_at, reference_version, writer)
    VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD.detection_id ELSE NEW.detection_id END,
            CASE WHEN TG_OP = 'DELETE' THEN OLD.observed_at ELSE NEW.observed_at END,
            CASE WHEN TG_TABLE_NAME = 'detection_enrichment' THEN ''
                 WHEN TG_OP = 'DELETE' THEN OLD.reference_version ELSE NEW.reference_version END,
            pg_current_xact_id())
    ON CONFLICT (detection_id, observed_at, reference_version) DO UPDATE SET writer = EXCLUDED.writer
        WHERE change.writer <> EXCLUDED.writer;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER fire_event_publication_context
    AFTER INSERT OR UPDATE OR DELETE ON detection_footprint_context
    FOR EACH ROW EXECUTE FUNCTION mark_fire_context_publication_change();
CREATE TRIGGER fire_event_publication_context_footprint
    AFTER UPDATE OF generated_footprint, footprint_version ON detection_enrichment
    FOR EACH ROW
    WHEN ((OLD.generated_footprint, OLD.footprint_version) IS DISTINCT FROM
          (NEW.generated_footprint, NEW.footprint_version))
    EXECUTE FUNCTION mark_fire_context_publication_change();

REVOKE ALL ON FUNCTION mark_fire_event_publication_change(), mark_fire_context_publication_change() FROM PUBLIC;

-- Event summaries store ISO 8601 timestamps with an explicit offset.
-- An explicit offset makes the conversion independent of the session time zone.
CREATE FUNCTION fire_event_seen_at(value text) RETURNS timestamptz
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE RETURN
    CASE WHEN value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
         THEN value::timestamptz END;

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP FUNCTION fire_event_seen_at(text);
DROP TRIGGER fire_event_publication_context_footprint ON detection_enrichment;
DROP TRIGGER fire_event_publication_context ON detection_footprint_context;
DROP FUNCTION mark_fire_context_publication_change();
DROP TRIGGER fire_event_publication_era5 ON fire_event_era5_weather;
DROP TRIGGER fire_event_publication_weather ON fire_event_weather;
DROP TRIGGER fire_event_publication_products ON fire_event_products;
DROP TRIGGER fire_event_publication_revision ON fire_events;
DROP TRIGGER fire_event_publication_identity ON fire_events;
DROP FUNCTION mark_fire_event_publication_change();
DROP TABLE fire_context_publication_changes, fire_event_publication_changes;
