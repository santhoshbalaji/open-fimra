-- +goose Up
SET LOCAL lock_timeout = '5s';

-- The retention floor is exclusive. Update it in the same transaction as
-- marker removal so catalogue snapshots always see both changes together.
CREATE TABLE fire_publication_marker_retention (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    floor xid8 NOT NULL DEFAULT '0'
);
INSERT INTO fire_publication_marker_retention DEFAULT VALUES;

-- +goose StatementBegin
CREATE FUNCTION prune_fire_publication_markers(retain_from xid8)
RETURNS TABLE (event_rows bigint, context_rows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    ceiling xid8;
BEGIN
    IF retain_from IS NULL THEN
        RAISE EXCEPTION 'A publication retention boundary is required';
    END IF;
    PERFORM 1 FROM public.fire_publication_marker_retention FOR UPDATE;
    -- A writer can start before the catalogue checkpoint and commit later.
    -- Its marker may replace a marker that is already eligible for pruning.
    ceiling := least(retain_from, pg_snapshot_xmin(pg_current_snapshot()));
    DELETE FROM public.fire_event_publication_changes
    WHERE ctid = ANY(ARRAY(
        SELECT ctid FROM public.fire_event_publication_changes
        WHERE writer < ceiling ORDER BY writer LIMIT 10000 FOR UPDATE SKIP LOCKED
    ));
    GET DIAGNOSTICS event_rows = ROW_COUNT;
    DELETE FROM public.fire_context_publication_changes
    WHERE ctid = ANY(ARRAY(
        SELECT ctid FROM public.fire_context_publication_changes
        WHERE writer < ceiling ORDER BY writer LIMIT 10000 FOR UPDATE SKIP LOCKED
    ));
    GET DIAGNOSTICS context_rows = ROW_COUNT;
    IF event_rows > 0 OR context_rows > 0 THEN
        UPDATE public.fire_publication_marker_retention SET floor = ceiling WHERE floor < ceiling;
    END IF;
    RETURN NEXT;
END;
$$;
-- +goose StatementEnd

REVOKE ALL ON FUNCTION prune_fire_publication_markers(xid8) FROM PUBLIC;

-- +goose Down
SET LOCAL lock_timeout = '5s';
-- Keep the retention floor after marker deletion. Dropping it would let a
-- restored catalogue silently resume past missing changes.
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM fire_publication_marker_retention WHERE floor > '0') THEN
        RAISE EXCEPTION 'Restore a database backup from before marker pruning to roll back this migration';
    END IF;
END;
$$;
-- +goose StatementEnd
DROP FUNCTION prune_fire_publication_markers(xid8);
DROP TABLE fire_publication_marker_retention;
