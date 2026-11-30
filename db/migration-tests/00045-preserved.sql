DO $$
DECLARE
    baseline record;
    current_rows jsonb;
BEGIN
    FOR baseline IN SELECT * FROM migration_baseline LOOP
        EXECUTE format('SELECT jsonb_agg(to_jsonb(t) - ARRAY[''installation_poll'', ''coverage_key'', ''latest_by_satellite''] ORDER BY to_jsonb(t) - ARRAY[''installation_poll'', ''coverage_key'', ''latest_by_satellite''])
                        FROM %I t', baseline.table_name) INTO current_rows;
        IF baseline.rows IS DISTINCT FROM current_rows THEN
            RAISE EXCEPTION 'migration changed historic rows in %', baseline.table_name;
        END IF;
    END LOOP;
END $$;
