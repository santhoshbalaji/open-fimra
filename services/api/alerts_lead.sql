-- The people who can lead a case: those on duty where it lies, then those on
-- duty in units asked for help, then everyone in its units. Each person is
-- listed once, in the first group they belong to.
WITH target AS (
    SELECT a.* FROM alerts a WHERE a.id = $3 AND EXISTS (SELECT FROM alert_roles($1, $2, $3))
), shifts AS (
    SELECT s.id, s.name, su.hierarchy_id, su.unit_path, m.user_id
    FROM duty_shifts s JOIN target a ON a.workspace_id = s.workspace_id
    JOIN duty_members m ON m.shift_id = s.id
    JOIN duty_service_units su ON su.shift_id = s.id
    WHERE s.cancelled_at IS NULL AND statement_timestamp() BETWEEN s.starts_at AND s.ends_at
), asked AS (
    SELECT (r.target->>'path')::ltree AS path, r.target->>'name' AS name
    FROM alert_support_requests r JOIN target a ON a.id = r.alert_id
), candidates AS (
    SELECT s.user_id, 1 AS rank, 'duty' AS kind, s.name AS label
    FROM shifts s JOIN target a ON a.unit_paths <@ s.unit_path
    UNION ALL
    SELECT s.user_id, 2, 'help', asked.name
    FROM shifts s JOIN asked ON s.unit_path <@ asked.path OR asked.path <@ s.unit_path
    UNION ALL
    SELECT r.user_id, 3, 'unit', u.name
    FROM role_assignments r JOIN target a ON a.workspace_id = r.workspace_id
    JOIN units u ON u.hierarchy_id = r.hierarchy_id AND u.current_path = r.unit_path
    WHERE u.depth > 0 AND a.unit_paths <@ r.unit_path AND r.role_slug IN ('field_staff', 'range_officer', 'division_officer')
), people AS (
    SELECT DISTINCT ON (c.user_id) c.*
    FROM candidates c JOIN users p ON p.id = c.user_id
    WHERE p.stopped_at IS NULL
    ORDER BY c.user_id, c.rank
), current_leads AS (
    SELECT DISTINCT ON (l.alert_id) l.alert_id, l.user_id
    FROM alert_leads l ORDER BY l.alert_id, l.id DESC
)
SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', p.user_id::text, 'name', who.display_name, 'kind', p.kind, 'group', p.label,
        'role', (SELECT r.role_slug FROM role_assignments r JOIN target a ON a.workspace_id = r.workspace_id
                 WHERE r.user_id = p.user_id ORDER BY r.role_slug = 'field_staff', r.role_slug LIMIT 1),
        'unit', (SELECT u.name FROM role_assignments r JOIN target a ON a.workspace_id = r.workspace_id
                 JOIN units u ON u.hierarchy_id = r.hierarchy_id AND u.current_path = r.unit_path
                 WHERE r.user_id = p.user_id ORDER BY u.depth DESC LIMIT 1),
        'openCases', (SELECT count(*) FROM current_leads l JOIN workflow_instances i ON i.alert_id = l.alert_id
                      JOIN workflow_steps s ON (s.template_id, s.slug) = (i.template_id, i.current_step)
                      WHERE l.user_id = p.user_id AND NOT s.terminal))
    ORDER BY p.rank, p.label, who.display_name, p.user_id), '[]')
FROM people p JOIN users who ON who.id = p.user_id
HAVING EXISTS (SELECT FROM target)
