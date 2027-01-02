-- People added by the state administrator, and the range officer role.
--
-- A range officer holds field staff's grant at the same unit, so every rule
-- for field staff covers them. On top of it they assign the cases of their
-- range and approve or return its field reports, never their own.

-- +goose Up
INSERT INTO roles (slug, description) VALUES
    ('range_officer', 'Works like field staff in a range, assigns its cases and reviews its field reports.');

-- A person added by an administrator has a row before they first sign in.
-- last_seen_at stays empty until then.
ALTER TABLE users
    ALTER COLUMN last_seen_at DROP NOT NULL,
    ADD COLUMN phone text CHECK (phone ~ '^\+?[0-9][0-9 ]{5,19}$'),
    ADD COLUMN stopped_at timestamptz;

CREATE VIEW held_role_assignments AS
SELECT user_id, workspace_id, hierarchy_id, unit_path, role_slug FROM role_assignments
UNION
SELECT user_id, workspace_id, hierarchy_id, unit_path, 'field_staff' FROM role_assignments
WHERE role_slug = 'range_officer';

CREATE OR REPLACE VIEW permanent_alert_grants AS
SELECT a.workspace_id, w.slug, a.hierarchy_id, a.unit_path, a.role_slug, u.depth,
       caller.oidc_subject, caller.id AS user_id,
       u.depth=0 OR COALESCE(u.depth<=division.depth,false) AS can_review
FROM held_role_assignments a JOIN users caller ON caller.id=a.user_id
JOIN workspaces w ON w.id=a.workspace_id
JOIN units u ON u.hierarchy_id=a.hierarchy_id AND u.current_path=a.unit_path
LEFT JOIN hierarchy_levels division ON division.hierarchy_id=u.hierarchy_id AND division.slug='division';

CREATE OR REPLACE VIEW alert_grants AS
SELECT a.workspace_id, w.slug, a.hierarchy_id, a.unit_path, a.role_slug, u.depth,
       caller.oidc_subject, caller.id AS user_id,
       u.depth=0 OR (COALESCE(u.depth<=division.depth,false) AND
           (a.role_slug = 'division_officer' OR EXISTS (SELECT FROM role_assignments home
               WHERE (home.user_id, home.workspace_id, home.hierarchy_id, home.unit_path, home.role_slug) =
                     (a.user_id, a.workspace_id, a.hierarchy_id, a.unit_path, a.role_slug)))) AS can_review
FROM (SELECT * FROM operational_role_assignments UNION SELECT * FROM held_role_assignments) a
JOIN users caller ON caller.id=a.user_id
JOIN workspaces w ON w.id=a.workspace_id
JOIN units u ON u.hierarchy_id=a.hierarchy_id AND u.current_path=a.unit_path
LEFT JOIN hierarchy_levels division ON division.hierarchy_id=u.hierarchy_id AND division.slug='division';

-- The one rule for who may approve or return a field report on a case, until
-- approval paths replace it: a supervising officer of the case, or a range
-- officer whose range covers it, on anyone's report but their own.
-- +goose StatementBegin
CREATE FUNCTION may_review_report(role_slug text, officer boolean, reviewer uuid, author uuid)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT officer OR (role_slug = 'range_officer' AND reviewer IS DISTINCT FROM author);
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION can_dispatch_alert(a alerts, g alert_grants) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT g.workspace_id = a.workspace_id
       AND (g.role_slug = 'range_officer' OR (g.can_review AND g.role_slug IN ('state_admin', 'division_officer')))
       AND match_under_grant(
           CASE WHEN a.queue = 'unit' THEN dispatch_paths(a.dispatch_lead, '[]', a.original_dispatch->'candidatePaths')
                ELSE a.hierarchy_unit_paths END,
           g.hierarchy_id, g.unit_path, g.depth);
$$;
-- +goose StatementEnd

-- Range officers name the team they send, as officers do.
UPDATE workflow_transitions SET allowed_roles = allowed_roles || 'range_officer'::text
WHERE to_step = 'assigned' AND NOT 'range_officer' = ANY(allowed_roles);

-- +goose Down
UPDATE workflow_transitions SET allowed_roles = array_remove(allowed_roles, 'range_officer')
WHERE 'range_officer' = ANY(allowed_roles);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION can_dispatch_alert(a alerts, g alert_grants) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT g.workspace_id = a.workspace_id AND g.can_review AND g.role_slug IN ('state_admin', 'division_officer')
       AND match_under_grant(
           CASE WHEN a.queue = 'unit' THEN dispatch_paths(a.dispatch_lead, '[]', a.original_dispatch->'candidatePaths')
                ELSE a.hierarchy_unit_paths END,
           g.hierarchy_id, g.unit_path, g.depth);
$$;
-- +goose StatementEnd
DROP FUNCTION may_review_report(text, boolean, uuid, uuid);

CREATE OR REPLACE VIEW alert_grants AS
SELECT a.workspace_id, w.slug, a.hierarchy_id, a.unit_path, a.role_slug, u.depth,
       caller.oidc_subject, caller.id AS user_id,
       u.depth=0 OR (COALESCE(u.depth<=division.depth,false) AND
           (a.role_slug = 'division_officer' OR EXISTS (SELECT FROM role_assignments home
               WHERE (home.user_id, home.workspace_id, home.hierarchy_id, home.unit_path, home.role_slug) =
                     (a.user_id, a.workspace_id, a.hierarchy_id, a.unit_path, a.role_slug)))) AS can_review
FROM operational_role_assignments a JOIN users caller ON caller.id=a.user_id
JOIN workspaces w ON w.id=a.workspace_id
JOIN units u ON u.hierarchy_id=a.hierarchy_id AND u.current_path=a.unit_path
LEFT JOIN hierarchy_levels division ON division.hierarchy_id=u.hierarchy_id AND division.slug='division';

CREATE OR REPLACE VIEW permanent_alert_grants AS
SELECT a.workspace_id, w.slug, a.hierarchy_id, a.unit_path, a.role_slug, u.depth,
       caller.oidc_subject, caller.id AS user_id,
       u.depth=0 OR COALESCE(u.depth<=division.depth,false) AS can_review
FROM role_assignments a JOIN users caller ON caller.id=a.user_id
JOIN workspaces w ON w.id=a.workspace_id
JOIN units u ON u.hierarchy_id=a.hierarchy_id AND u.current_path=a.unit_path
LEFT JOIN hierarchy_levels division ON division.hierarchy_id=u.hierarchy_id AND division.slug='division';

DROP VIEW held_role_assignments;

-- A range officer keeps field staff's grant.
INSERT INTO role_assignments (user_id, workspace_id, hierarchy_id, unit_path, role_slug, granted_by, granted_at)
SELECT user_id, workspace_id, hierarchy_id, unit_path, 'field_staff', granted_by, granted_at
FROM role_assignments WHERE role_slug = 'range_officer'
ON CONFLICT DO NOTHING;
DELETE FROM role_assignments WHERE role_slug = 'range_officer';
DELETE FROM invitations WHERE role_slug = 'range_officer';
DELETE FROM roles WHERE slug = 'range_officer';

UPDATE users SET last_seen_at = created_at WHERE last_seen_at IS NULL;
ALTER TABLE users
    ALTER COLUMN last_seen_at SET NOT NULL,
    DROP COLUMN phone,
    DROP COLUMN stopped_at;
