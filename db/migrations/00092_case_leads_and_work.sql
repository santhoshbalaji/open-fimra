-- The person who leads a case, who accepts new cases first, whether maps may
-- show pictures from outside services, and the work lists of the map panel.

-- +goose Up
CREATE TABLE alert_leads (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    alert_id bigint NOT NULL REFERENCES alerts ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users,
    note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
    set_by uuid NOT NULL REFERENCES users,
    set_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX alert_leads_alert_idx ON alert_leads (alert_id, id DESC);
CREATE INDEX alert_leads_user_idx ON alert_leads (user_id, alert_id);

ALTER TABLE workspaces
    ADD COLUMN new_cases_to text NOT NULL DEFAULT 'range' CHECK (new_cases_to IN ('range', 'division')),
    ADD COLUMN outside_pictures boolean NOT NULL DEFAULT true;

-- Whether a caller works at the level that accepts new cases, or below it.
-- Without that level in their hierarchy, everyone does.
-- +goose StatementBegin
CREATE FUNCTION takes_new_cases(subject text, workspace_slug text) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT FROM alert_grants g JOIN workspaces w ON w.id = g.workspace_id
        LEFT JOIN hierarchy_levels l ON l.hierarchy_id = g.hierarchy_id AND l.slug = w.new_cases_to
        WHERE g.oidc_subject = subject AND g.slug = workspace_slug AND (l.depth IS NULL OR g.depth >= l.depth));
$$;
-- +goose StatementEnd

-- The one list an open case belongs to on the map panel, the case table and
-- My work. A new case rests with the level that accepts it until it is late.
-- +goose StatementBegin
CREATE FUNCTION alert_work_bucket(queue text, step text, terminal boolean, report_pending boolean,
                                  due_at timestamptz, takes_new boolean) RETURNS text LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN terminal THEN NULL
                WHEN queue <> 'unit' THEN 'needs_unit'
                WHEN due_at < now() THEN 'due_now'
                WHEN step = 'new' AND NOT takes_new THEN NULL
                WHEN due_at <= now() + interval '2 hours' THEN 'due_now'
                WHEN report_pending OR step = 'verified' THEN 'waiting_review'
                ELSE 'waiting_report' END;
$$;
-- +goose StatementEnd

-- One satellite pass: the same satellite within half an hour.
-- +goose StatementBegin
CREATE FUNCTION satellite_pass(satellite text, product text, observed_at timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT coalesce(nullif(satellite, ''), product) || '@' || floor(extract(epoch FROM observed_at) / 1800)::bigint;
$$;
-- +goose StatementEnd

-- A large fire follows the Forest Survey of India: three or more VIIRS
-- hotspots of an incident in one pass.
-- +goose StatementBegin
CREATE FUNCTION incident_is_large(incident bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT FROM incident_members m JOIN alerts a ON a.id = m.alert_id
        JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
        WHERE m.incident_id = incident AND d.instrument = 'VIIRS'
        GROUP BY satellite_pass(d.satellite, d.product, d.observed_at) HAVING count(*) >= 3);
$$;
-- +goose StatementEnd

-- The rule from migration 00028. The new-case notice goes to the level that
-- accepts new cases; root grants follow their own rules.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION enqueue_alert_notifications(a alerts, kind text, source_id bigint) RETURNS void LANGUAGE sql AS $$
    INSERT INTO notifications(workspace_id, event, event_id, alert_id, recipient_id, channel, status)
    SELECT a.workspace_id, kind, source_id, a.id, g.user_id, r.channel,
           CASE r.channel WHEN 'in_app' THEN 'delivered' ELSE 'pending' END
    FROM notification_rules r JOIN alert_grants g USING (workspace_id)
    JOIN users u ON u.id = g.user_id
    JOIN workspaces w ON w.id = a.workspace_id
    WHERE r.workspace_id = a.workspace_id AND r.event = kind
      AND (r.queue IS NULL OR r.queue = a.queue)
      AND (r.forest_class IS NULL OR r.forest_class = a.forest_class)
      AND CASE r.recipients WHEN 'reviewers' THEN g.can_review WHEN 'root' THEN g.depth = 0
                            WHEN 'division_officer' THEN g.role_slug = 'division_officer' AND g.can_review
                            ELSE g.role_slug = r.recipients END
      AND alert_path_visible(a.queue, a.hierarchy_unit_paths, g.can_review, g.hierarchy_id, g.unit_path, g.depth)
      AND CASE r.channel WHEN 'in_app' THEN true
                         WHEN 'email' THEN u.notification_email IS NOT NULL AND NOT u.notification_email_muted
                         ELSE EXISTS (SELECT FROM devices d WHERE d.user_id = g.user_id AND device_can_push(d)) END
      AND (kind <> 'alert_new' OR a.queue <> 'unit' OR g.depth = 0 OR CASE w.new_cases_to
            WHEN 'division' THEN g.role_slug NOT IN ('field_staff', 'range_officer')
            ELSE g.role_slug <> 'division_officer' END)
      AND (kind <> 'alert_new' OR NOT EXISTS (
          SELECT FROM incident_members mine
          JOIN incident_members other ON other.incident_id = mine.incident_id AND other.alert_id <> a.id
          JOIN notifications earlier ON earlier.alert_id = other.alert_id AND earlier.event = 'alert_new'
          WHERE mine.alert_id = a.id AND earlier.recipient_id = g.user_id AND earlier.channel = r.channel))
    ON CONFLICT DO NOTHING;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION enqueue_alert_notifications(a alerts, kind text, source_id bigint) RETURNS void LANGUAGE sql AS $$
    INSERT INTO notifications(workspace_id, event, event_id, alert_id, recipient_id, channel, status)
    SELECT a.workspace_id, kind, source_id, a.id, g.user_id, r.channel,
           CASE r.channel WHEN 'in_app' THEN 'delivered' ELSE 'pending' END
    FROM notification_rules r JOIN alert_grants g USING (workspace_id)
    JOIN users u ON u.id = g.user_id
    WHERE r.workspace_id = a.workspace_id AND r.event = kind
      AND (r.queue IS NULL OR r.queue = a.queue)
      AND (r.forest_class IS NULL OR r.forest_class = a.forest_class)
      AND CASE r.recipients WHEN 'reviewers' THEN g.can_review WHEN 'root' THEN g.depth = 0
                            WHEN 'division_officer' THEN g.role_slug = 'division_officer' AND g.can_review
                            ELSE g.role_slug = r.recipients END
      AND alert_path_visible(a.queue, a.hierarchy_unit_paths, g.can_review, g.hierarchy_id, g.unit_path, g.depth)
      AND CASE r.channel WHEN 'in_app' THEN true
                         WHEN 'email' THEN u.notification_email IS NOT NULL AND NOT u.notification_email_muted
                         ELSE EXISTS (SELECT FROM devices d WHERE d.user_id = g.user_id AND device_can_push(d)) END
      AND (kind <> 'alert_new' OR NOT EXISTS (
          SELECT FROM incident_members mine
          JOIN incident_members other ON other.incident_id = mine.incident_id AND other.alert_id <> a.id
          JOIN notifications earlier ON earlier.alert_id = other.alert_id AND earlier.event = 'alert_new'
          WHERE mine.alert_id = a.id AND earlier.recipient_id = g.user_id AND earlier.channel = r.channel))
    ON CONFLICT DO NOTHING;
$$;
-- +goose StatementEnd
DROP FUNCTION incident_is_large(bigint);
DROP FUNCTION satellite_pass(text, text, timestamptz);
DROP FUNCTION alert_work_bucket(text, text, boolean, boolean, timestamptz, boolean);
DROP FUNCTION takes_new_cases(text, text);
ALTER TABLE workspaces DROP COLUMN new_cases_to, DROP COLUMN outside_pictures;
DROP TABLE alert_leads;
