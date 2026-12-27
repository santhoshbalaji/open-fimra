-- +goose Up
SET LOCAL lock_timeout = '5s';

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.mark_fire_event_publication_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    -- Routine roles have no DELETE grant on these tables. The setting
    -- is a PostgreSQL custom parameter and any connection can set it.
    IF TG_OP = 'DELETE' AND TG_TABLE_SCHEMA = 'public'
        AND TG_TABLE_NAME IN ('fire_event_products', 'fire_event_weather', 'fire_event_era5_weather')
        AND current_setting('fimra.skip_publication_change', true) = 'on' THEN
        RETURN NULL;
    END IF;

    INSERT INTO public.fire_event_publication_changes AS change (event_id, writer)
    VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD.event_id ELSE NEW.event_id END, pg_current_xact_id())
    ON CONFLICT (event_id) DO UPDATE SET writer = EXCLUDED.writer
        WHERE change.writer <> EXCLUDED.writer;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

-- +goose Down
SET LOCAL lock_timeout = '5s';

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.mark_fire_event_publication_change() RETURNS trigger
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
