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

-- Kept on the incident, because a season's map asks it of every hotspot.
ALTER TABLE incidents ADD COLUMN is_large boolean NOT NULL DEFAULT false;
UPDATE incidents SET is_large = true WHERE incident_is_large(id);

-- +goose StatementBegin
CREATE FUNCTION keep_incident_large() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE incidents i SET is_large = NOT i.is_large
    WHERE i.id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.incident_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.incident_id END)
      AND NOT (TG_OP = 'INSERT' AND i.is_large) AND i.is_large <> incident_is_large(i.id);
    RETURN NULL;
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER incident_members_large AFTER INSERT OR DELETE OR UPDATE OF incident_id ON incident_members
    FOR EACH ROW EXECUTE FUNCTION keep_incident_large();

-- The open cases are few beside a season's closed ones.
CREATE INDEX workflow_instances_step_idx ON workflow_instances (template_id, current_step) WHERE alert_id IS NOT NULL;

-- +goose Down
DROP INDEX workflow_instances_step_idx;
DROP TRIGGER incident_members_large ON incident_members;
DROP FUNCTION keep_incident_large();
ALTER TABLE incidents DROP COLUMN is_large;
DROP FUNCTION incident_is_large(bigint);
DROP FUNCTION satellite_pass(text, text, timestamptz);
DROP FUNCTION alert_work_bucket(text, text, boolean, boolean, timestamptz, boolean);
DROP FUNCTION takes_new_cases(text, text);
ALTER TABLE workspaces DROP COLUMN new_cases_to, DROP COLUMN outside_pictures;
DROP TABLE alert_leads;
