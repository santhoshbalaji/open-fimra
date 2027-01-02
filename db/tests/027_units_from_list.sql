BEGIN;
DO $$
DECLARE
    ws uuid;
    h uuid;
    at timestamptz := date_trunc('minute', now()) - interval '1 hour';
    d bigint;
    ids bigint[] := '{}';
    m detection_matches;
    r record;
BEGIN
    PERFORM ensure_detection_partition(at::date);
    INSERT INTO workspaces(slug,name,settings) VALUES ('test-units-list','Test list','{"stateCode":"99"}') RETURNING id INTO ws;
    INSERT INTO hierarchies(workspace_id,slug,name,kind) VALUES (ws,'territorial','Territorial','territorial') RETURNING id INTO h;
    INSERT INTO workspace_setup(workspace_id,mode,hierarchy_id) VALUES (ws,'state',h);
    INSERT INTO hierarchy_levels(hierarchy_id,depth,slug,labels) VALUES
        (h,0,'state','{"en":"State"}'), (h,1,'division','{"en":"Division"}'), (h,2,'range','{"en":"Range"}');
    INSERT INTO units(hierarchy_id,depth,code,name,path,valid_from) VALUES
        (h,0,'99','Test State','s99','-infinity'),
        (h,1,'hill','Hill Division','s99.hill','-infinity'),
        (h,2,'r1','Range One','s99.hill.r1','-infinity'),
        (h,2,'r2','Range Two','s99.hill.r2','-infinity'),
        (h,1,'lake','Lake Division','s99.lake','-infinity');
    INSERT INTO workspace_districts(workspace_id,code,name) VALUES
        (ws,'901','North'), (ws,'902','Middle'), (ws,'903','South'), (ws,'904','Far');
    INSERT INTO unit_districts(workspace_id,hierarchy_id,unit_path,district_code) VALUES
        (ws,h,'s99.hill.r1','901'),              -- North: only Range One
        (ws,h,'s99.hill.r1','902'), (ws,h,'s99.hill.r2','902'),  -- Middle: two ranges of Hill
        (ws,h,'s99.hill','903'), (ws,h,'s99.lake','903');        -- South: two divisions
    INSERT INTO detection_places(source_key,state_code,district_code,observed_at) VALUES
        ('test:north','99','901',at), ('test:middle','99','902',at), ('test:south','99','903',at),
        ('test:far','99','904',at), ('test:other','98','801',at);

    FOR r IN SELECT * FROM (VALUES
        ('test:north', 'unit', 's99.hill.r1', NULL::text),
        ('test:middle', 'triage', 's99.hill', 'shared_district'),
        ('test:south', 'triage', 's99', 'shared_district'),
        ('test:far', 'triage', 's99', 'no_unit')) t(key, queue, path, reason)
    LOOP
        INSERT INTO detections(source,product,source_key,observed_at,geom)
        VALUES ('test','test',r.key,at,ST_SetSRID(ST_Point(10,10),4326)) RETURNING id INTO d;
        ids := ids || d;
        SELECT * INTO m FROM classify_detection(ws,d,at,ST_SetSRID(ST_Point(10,10),4326));
        ASSERT m.forest_class = 'inside', r.key || ': a Fire Map hotspot is in tree cover without a tree cover map';
        ASSERT m.triage_reason IS NOT DISTINCT FROM r.reason, r.key || ': triage reason ' || coalesce(m.triage_reason,'none');
        -- A case that needs a unit has none; it waits where its choices meet.
        ASSERT m.beat_paths->>(h::text) = jsonb_build_array(r.path)::text, r.key || ': waits at ' || coalesce(m.beat_paths::text, '-');
        ASSERT (SELECT (queue, coalesce(unit_path::text, m.beat_paths->(h::text)->>0)) = (r.queue, r.path)
                AND (queue = 'triage') = (unit_path IS NULL) FROM alert_route(m)),
            r.key || ': routed to ' || (SELECT queue || ' ' || coalesce(unit_path::text,'-') FROM alert_route(m));
        ASSERT m.boundary_snapshot->>'unitsFrom' = 'districts', r.key || ': the snapshot says how the unit was chosen';
    END LOOP;

    ASSERT (SELECT hierarchy_unit_paths->h::text FROM classify_detection(ws,ids[1],at,ST_SetSRID(ST_Point(10,10),4326)))
        = '["s99", "s99.hill", "s99.hill.r1"]'::jsonb, 'a unique case is seen only along its own line';
    ASSERT (SELECT hierarchy_unit_paths->h::text FROM classify_detection(ws,ids[3],at,ST_SetSRID(ST_Point(10,10),4326)))
        = '["s99", "s99.hill", "s99.lake"]'::jsonb, 'a shared case offers the units that share the district';
    ASSERT (SELECT hierarchy->'territorial' FROM classify_detection(ws,ids[3],at,ST_SetSRID(ST_Point(10,10),4326)))
        = '{"state": {"code": "99", "name": "Test State"}}'::jsonb, 'a shared case names no division yet';

    INSERT INTO detections(source,product,source_key,observed_at,geom)
    VALUES ('test','test','test:other',at,ST_SetSRID(ST_Point(10,10),4326)) RETURNING id INTO d;
    ASSERT NOT EXISTS (SELECT FROM classify_detection(ws,d,at,ST_SetSRID(ST_Point(10,10),4326))),
        'a hotspot placed in another state is not matched';
    INSERT INTO detections(source,product,source_key,observed_at,geom)
    VALUES ('test','test','test:unplaced',at,ST_SetSRID(ST_Point(10,10),4326)) RETURNING id INTO d;
    ASSERT NOT EXISTS (SELECT FROM classify_detection(ws,d,at,ST_SetSRID(ST_Point(10,10),4326))),
        'without a place or a tree cover map a hotspot waits for the Fire Map';

    DELETE FROM unit_districts WHERE workspace_id = ws;
    DELETE FROM units WHERE hierarchy_id = h AND depth > 0;
    SELECT * INTO m FROM classify_detection(ws,ids[2],at,ST_SetSRID(ST_Point(10,10),4326));
    ASSERT (SELECT (queue, unit_path::text) = ('unit', 's99') FROM alert_route(m)),
        'with the whole state as one unit a case goes to the state';
END $$;
ROLLBACK;
