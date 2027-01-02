BEGIN;
DO $$
DECLARE
    ws uuid;
    hierarchy uuid;
    officer uuid;
    guard uuid;
BEGIN
    INSERT INTO workspaces(slug,name) VALUES ('test-range-officers','Test range officers') RETURNING id INTO ws;
    INSERT INTO hierarchies(workspace_id,slug,name,kind)
    VALUES (ws,'test','Test','territorial') RETURNING id INTO hierarchy;
    INSERT INTO hierarchy_levels(hierarchy_id,depth,slug,labels) VALUES
        (hierarchy,0,'state','{"en":"State"}'),
        (hierarchy,1,'division','{"en":"Division"}'),
        (hierarchy,2,'range','{"en":"Range"}'),
        (hierarchy,3,'beat','{"en":"Beat"}');
    INSERT INTO units(hierarchy_id,depth,code,name,path) VALUES
        (hierarchy,0,'TEST','Test State','test'),
        (hierarchy,1,'D1','Test Division','test.d1'),
        (hierarchy,2,'R1','Test Range One','test.d1.r1'),
        (hierarchy,2,'R2','Test Range Two','test.d1.r2'),
        (hierarchy,3,'B1','Test Beat One','test.d1.r1.b1');
    INSERT INTO users(oidc_subject,username,display_name,last_seen_at)
    VALUES ('test-range-officer','test.range','Test Range Officer',NULL) RETURNING id INTO officer;
    INSERT INTO users(oidc_subject,username,display_name)
    VALUES ('test-beat-guard','test.guard','Test Beat Guard') RETURNING id INTO guard;
    INSERT INTO role_assignments(user_id,workspace_id,hierarchy_id,unit_path,role_slug) VALUES
        (officer,ws,hierarchy,'test.d1.r1','range_officer'),
        (guard,ws,hierarchy,'test.d1.r1.b1','field_staff');

    ASSERT (SELECT array_agg(role_slug ORDER BY role_slug) FROM alert_grants WHERE user_id=officer)
        = ARRAY['field_staff','range_officer'], 'a range officer also holds field staff''s grant';
    ASSERT (SELECT count(*) FROM permanent_alert_grants WHERE user_id=officer AND role_slug='field_staff')=1,
        'permanent rules for field staff cover range officers';
    ASSERT NOT EXISTS (SELECT FROM alert_grants WHERE user_id=officer AND can_review),
        'a range officer does not see the review queues';
    ASSERT (SELECT count(*) FROM alert_grants g WHERE g.user_id=officer AND g.role_slug='range_officer' AND
            alert_path_visible('unit',jsonb_build_object(hierarchy,'["test.d1.r1.b1"]'::jsonb),
                g.can_review,g.hierarchy_id,g.unit_path,g.depth))=1,
        'a range officer sees the cases of their beats';
    ASSERT NOT EXISTS (SELECT FROM alert_grants g WHERE g.user_id=officer AND
            alert_path_visible('unit',jsonb_build_object(hierarchy,'["test.d1.r2"]'::jsonb),
                g.can_review,g.hierarchy_id,g.unit_path,g.depth)),
        'a range officer does not see another range''s cases';

    ASSERT may_review_report('range_officer',false,officer,guard), 'a range officer reviews a beat guard''s report';
    ASSERT NOT may_review_report('range_officer',false,officer,officer), 'a range officer never reviews their own report';
    ASSERT NOT may_review_report('field_staff',false,guard,officer), 'field staff do not review reports';
    ASSERT may_review_report('division_officer',true,officer,officer), 'officers keep their rights';

    ASSERT (SELECT bool_and(range_officer = ('range_officer' = ANY(allowed_roles)))
            FROM (SELECT allowed_roles, to_step = 'assigned' AS range_officer FROM workflow_transitions) t),
        'range officers may record the assigned step and no other officer step';
    ASSERT (SELECT stopped_at IS NULL AND last_seen_at IS NULL FROM users WHERE id=officer),
        'an added person has not signed in yet';
END $$;
ROLLBACK;
