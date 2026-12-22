-- +goose Up
-- The cluster worker leaves unchanged passes in place. It records the refresh
-- here so the link worker still queues that day's events for a status check.
ALTER TABLE fire_link_input_days ADD COLUMN refreshed xid8;
ALTER TABLE fire_link_days ADD COLUMN rechecked xid8;

-- +goose StatementBegin
CREATE FUNCTION public.queue_fire_event_recheck() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    -- Cover the days that relinking this day would have revisited.
    INSERT INTO public.fire_event_dirty_groups AS queued (parameter_version, group_key)
    SELECT parameter_version, group_key FROM public.fire_provisional_cluster_links
    WHERE parameter_version = NEW.parameter_version AND day BETWEEN NEW.day AND NEW.day + 1
    UNION
    SELECT parameter_version, group_key FROM public.fire_provisional_coarse_links
    WHERE parameter_version = NEW.parameter_version AND day BETWEEN NEW.day - 1 AND NEW.day + 2
      AND group_key IS NOT NULL
    ORDER BY 1, 2
    ON CONFLICT (parameter_version, group_key) DO UPDATE
       SET ready_at = '-infinity', generation = excluded.generation
    WHERE queued.generation <> excluded.generation;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.queue_fire_event_recheck() FROM PUBLIC;

CREATE TRIGGER queue_event_recheck AFTER UPDATE OF rechecked ON fire_link_days
    FOR EACH ROW WHEN (OLD.rechecked IS DISTINCT FROM NEW.rechecked)
    EXECUTE FUNCTION queue_fire_event_recheck();

-- +goose Down
DROP TRIGGER queue_event_recheck ON fire_link_days;
DROP FUNCTION public.queue_fire_event_recheck();
ALTER TABLE fire_link_days DROP COLUMN rechecked;
ALTER TABLE fire_link_input_days DROP COLUMN refreshed;
