-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE INDEX fire_provisional_groups_start_idx
    ON fire_provisional_groups (parameter_version, first_observed_at, group_key);
CREATE INDEX fire_provisional_coarse_links_group_idx
    ON fire_provisional_coarse_links (parameter_version, group_key) WHERE outcome = 'attached';

CREATE TABLE fire_event_dirty_groups (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    group_key text NOT NULL,
    ready_at timestamptz NOT NULL DEFAULT '-infinity',
    generation xid8 NOT NULL DEFAULT pg_current_xact_id(),
    PRIMARY KEY (parameter_version, group_key)
);
CREATE INDEX fire_event_work_idx ON fire_event_dirty_groups (parameter_version, ready_at, group_key);

-- The queue write commits with the linker's assignments. The link role needs
-- no access to the event ledger or to the queue outside its own triggers.
-- +goose StatementBegin
CREATE FUNCTION public.queue_fire_event_groups() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    INSERT INTO public.fire_event_dirty_groups AS queued (parameter_version, group_key)
    SELECT DISTINCT parameter_version, group_key FROM changed_event_groups WHERE group_key IS NOT NULL
    ORDER BY 1, 2
    ON CONFLICT (parameter_version, group_key) DO UPDATE
       SET ready_at = '-infinity', generation = excluded.generation
    WHERE queued.generation <> excluded.generation;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.queue_fire_event_groups() FROM PUBLIC;

CREATE TRIGGER queue_event_group_insert AFTER INSERT ON fire_provisional_groups
    REFERENCING NEW TABLE AS changed_event_groups FOR EACH STATEMENT EXECUTE FUNCTION queue_fire_event_groups();
CREATE TRIGGER queue_event_group_delete AFTER DELETE ON fire_provisional_groups
    REFERENCING OLD TABLE AS changed_event_groups FOR EACH STATEMENT EXECUTE FUNCTION queue_fire_event_groups();
CREATE TRIGGER queue_event_coarse_insert AFTER INSERT ON fire_provisional_coarse_links
    REFERENCING NEW TABLE AS changed_event_groups FOR EACH STATEMENT EXECUTE FUNCTION queue_fire_event_groups();
CREATE TRIGGER queue_event_coarse_delete AFTER DELETE ON fire_provisional_coarse_links
    REFERENCING OLD TABLE AS changed_event_groups FOR EACH STATEMENT EXECUTE FUNCTION queue_fire_event_groups();

CREATE TABLE fire_event_backfill_days (
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    day date NOT NULL,
    PRIMARY KEY (parameter_version, day)
);

CREATE TABLE fire_events (
    event_id text PRIMARY KEY CHECK (event_id ~ '^IN-[0-9]{4}-[A-Z2-7]{26}$'),
    parameter_version text NOT NULL REFERENCES fire_tracking_parameters (version),
    allocation_key text NOT NULL CHECK (allocation_key ~ '^[0-9a-f]{64}$'),
    group_key text,
    current_revision integer NOT NULL CHECK (current_revision > 0),
    merged_into text,
    next_status_at timestamptz,
    membership_key text,
    UNIQUE (parameter_version, group_key),
    UNIQUE (parameter_version, event_id),
    FOREIGN KEY (parameter_version, merged_into) REFERENCES fire_events (parameter_version, event_id),
    CHECK (merged_into IS NULL OR (merged_into <> event_id AND group_key IS NULL)),
    CHECK (group_key IS NOT NULL OR next_status_at IS NULL)
);
CREATE INDEX fire_event_due_status_idx ON fire_events (parameter_version, next_status_at)
    WHERE next_status_at IS NOT NULL;

-- +goose StatementBegin
CREATE FUNCTION guard_fire_event_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.event_id, NEW.parameter_version, NEW.allocation_key) <>
       (OLD.event_id, OLD.parameter_version, OLD.allocation_key)
       OR NEW.current_revision NOT BETWEEN OLD.current_revision AND OLD.current_revision + 1
       OR (OLD.merged_into IS NOT NULL AND NEW.merged_into IS DISTINCT FROM OLD.merged_into) THEN
        RAISE EXCEPTION 'Invalid Fire Map identity transition';
    END IF;
    IF NEW.merged_into IS NOT NULL AND OLD.merged_into IS NULL THEN
        PERFORM 1 FROM fire_events WHERE event_id = NEW.merged_into AND merged_into IS NULL FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'The Fire Map merge target must be a survivor';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER guard_event_identity BEFORE UPDATE ON fire_events
    FOR EACH ROW EXECUTE FUNCTION guard_fire_event_update();

CREATE TABLE fire_event_footprints (
    footprint_key text PRIMARY KEY CHECK (footprint_key ~ '^[0-9a-f]{64}$'),
    footprint geometry(MultiPolygon, 4326) NOT NULL CHECK (NOT ST_IsEmpty(footprint) AND ST_IsValid(footprint))
);

CREATE TABLE fire_event_revisions (
    event_id text NOT NULL REFERENCES fire_events (event_id),
    revision integer NOT NULL CHECK (revision > 0),
    sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
    footprint_key text REFERENCES fire_event_footprints,
    changed_fields text[] NOT NULL CHECK (cardinality(changed_fields) > 0),
    reason text NOT NULL CHECK (reason IN ('initial', 'late_data', 'merge', 'split', 'correction', 'coverage')),
    input_watermark jsonb NOT NULL CHECK (jsonb_typeof(input_watermark) = 'object'),
    PRIMARY KEY (event_id, revision),
    UNIQUE (event_id, revision, sequence)
);
ALTER TABLE fire_events ADD FOREIGN KEY (event_id, current_revision)
    REFERENCES fire_event_revisions (event_id, revision) DEFERRABLE INITIALLY DEFERRED;

-- Each current VIIRS cluster and each canonical VIIRS observation have one
-- owner. Store physical observation keys alongside clusters for re-clustering.
CREATE TABLE fire_event_clusters (
    parameter_version text NOT NULL,
    cluster_key text NOT NULL,
    event_id text NOT NULL,
    PRIMARY KEY (parameter_version, cluster_key),
    FOREIGN KEY (parameter_version, event_id) REFERENCES fire_events (parameter_version, event_id)
);
CREATE INDEX fire_event_clusters_owner_idx ON fire_event_clusters (event_id);

CREATE TABLE fire_event_members (
    parameter_version text NOT NULL,
    root_id bigint NOT NULL,
    root_at timestamptz NOT NULL,
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    event_id text NOT NULL,
    PRIMARY KEY (parameter_version, root_id, root_at),
    FOREIGN KEY (parameter_version, event_id) REFERENCES fire_events (parameter_version, event_id)
);
CREATE INDEX fire_event_members_rep_idx ON fire_event_members (parameter_version, detection_id, observed_at);
CREATE INDEX fire_event_members_owner_idx ON fire_event_members (event_id);

-- Lineage connects revisions. A split branch can merge back later while
-- every edge still advances in ledger order. That also rules out self edges.
CREATE TABLE fire_event_lineage (
    predecessor_id text NOT NULL,
    predecessor_revision integer NOT NULL,
    predecessor_sequence bigint NOT NULL,
    successor_id text NOT NULL,
    successor_revision integer NOT NULL,
    successor_sequence bigint NOT NULL,
    relation text NOT NULL CHECK (relation IN ('merge', 'split')),
    PRIMARY KEY (predecessor_id, predecessor_revision, successor_id, successor_revision, relation),
    FOREIGN KEY (predecessor_id, predecessor_revision, predecessor_sequence)
        REFERENCES fire_event_revisions (event_id, revision, sequence),
    FOREIGN KEY (successor_id, successor_revision, successor_sequence)
        REFERENCES fire_event_revisions (event_id, revision, sequence),
    CHECK (predecessor_sequence < successor_sequence)
);

CREATE VIEW fire_event_current AS
SELECT e.event_id, e.parameter_version, e.current_revision AS revision, e.merged_into,
       r.sequence, r.summary, f.footprint
FROM fire_events e JOIN fire_event_revisions r ON (r.event_id, r.revision) = (e.event_id, e.current_revision)
LEFT JOIN fire_event_footprints f USING (footprint_key);

-- +goose StatementBegin
CREATE FUNCTION resolve_fire_event_id(requested_id text) RETURNS text
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE chain AS (
        SELECT event_id, merged_into FROM fire_events WHERE event_id = requested_id
        UNION ALL
        SELECT e.event_id, e.merged_into FROM chain c JOIN fire_events e ON e.event_id = c.merged_into
    ) CYCLE event_id SET cycle USING path
    SELECT event_id FROM chain WHERE merged_into IS NULL AND NOT cycle
$$;
-- +goose StatementEnd

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP FUNCTION resolve_fire_event_id(text);
DROP VIEW fire_event_current;
DROP TABLE fire_event_lineage, fire_event_members, fire_event_clusters;
ALTER TABLE fire_events DROP CONSTRAINT fire_events_event_id_current_revision_fkey;
DROP TABLE fire_event_revisions, fire_event_footprints, fire_events, fire_event_backfill_days;
DROP FUNCTION guard_fire_event_update();
DROP TRIGGER queue_event_coarse_delete ON fire_provisional_coarse_links;
DROP TRIGGER queue_event_coarse_insert ON fire_provisional_coarse_links;
DROP TRIGGER queue_event_group_delete ON fire_provisional_groups;
DROP TRIGGER queue_event_group_insert ON fire_provisional_groups;
DROP FUNCTION queue_fire_event_groups();
DROP TABLE fire_event_dirty_groups;
DROP INDEX fire_provisional_coarse_links_group_idx, fire_provisional_groups_start_idx;
