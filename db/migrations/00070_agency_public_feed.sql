-- +goose Up
-- These tables have no dependencies on the public event worker. The public
-- deployment applies the same migrations and grants its runtime no access here.
CREATE TABLE agency_public_feed (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    base_url text NOT NULL UNIQUE,
    epoch text NOT NULL DEFAULT '',
    sequence bigint NOT NULL DEFAULT 0 CHECK (sequence >= 0),
    observations_file text NOT NULL DEFAULT '',
    coverage_key bytea,
    fresh_until timestamptz
);

CREATE TABLE agency_public_events (
    id text PRIMARY KEY,
    revision integer NOT NULL CHECK (revision > 0),
    updated_at timestamptz NOT NULL,
    status text,
    detail_url text,
    observed_during tstzrange,
    location geography(Point, 4326),
    CHECK ((status IS NULL) = (observed_during IS NULL)),
    CHECK ((status IS NULL) = (detail_url IS NULL))
);

CREATE INDEX agency_public_events_match_idx
    ON agency_public_events USING gist (location, observed_during) WHERE status IS NOT NULL;

CREATE TABLE agency_public_event_members (
    event_id text NOT NULL REFERENCES agency_public_events (id) ON DELETE CASCADE,
    source_key text NOT NULL,
    PRIMARY KEY (event_id, source_key)
);
CREATE INDEX agency_public_event_members_key_idx ON agency_public_event_members (source_key, event_id);

CREATE TABLE agency_public_event_successors (
    event_id text NOT NULL REFERENCES agency_public_events (id) ON DELETE CASCADE,
    successor_id text NOT NULL,
    PRIMARY KEY (event_id, successor_id),
    CHECK (event_id <> successor_id)
);

CREATE TABLE incident_public_event_links (
    incident_id bigint NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    event_id text NOT NULL REFERENCES agency_public_events (id),
    decision text NOT NULL CHECK (decision IN ('confirmed', 'rejected')),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (incident_id, event_id)
);
CREATE INDEX incident_public_event_links_event_idx ON incident_public_event_links (event_id, incident_id);

-- +goose StatementBegin
CREATE FUNCTION incident_public_event_reviewable(subject text, workspace_slug text, incident bigint)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT FROM incidents i JOIN workspaces w ON w.id=i.workspace_id
        WHERE i.id=incident AND w.slug=workspace_slug AND i.merged_into IS NULL
          AND EXISTS (SELECT FROM incident_alert_roles(subject,workspace_slug,incident) WHERE officer)
          AND NOT EXISTS (
              SELECT FROM incident_members m WHERE m.incident_id=i.id
                AND NOT EXISTS (
                    SELECT FROM incident_alert_roles(subject,workspace_slug,incident) r
                    WHERE r.alert_id=m.alert_id AND r.officer
                )
          )
    );
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION incident_public_event_suggestions(subject text, workspace_slug text, incident bigint)
RETURNS TABLE (event_id text, evidence text) LANGUAGE sql STABLE AS $$
    WITH members AS MATERIALIZED (
        SELECT DISTINCT d.id, d.observed_at, d.source_key, d.geom
        FROM incident_alert_roles(subject,workspace_slug,incident) r
        JOIN alerts a ON a.id=r.alert_id
        JOIN detections d ON (d.id,d.observed_at)=(a.detection_id,a.observed_at)
    ), keys AS (
        SELECT source_key FROM members
        UNION
        SELECT d.source_key FROM members m
        JOIN detection_links l ON (l.primary_id,l.primary_observed_at)=(m.id,m.observed_at)
        JOIN detections d ON (d.id,d.observed_at)=(l.detection_id,l.observed_at)
    ), exact AS MATERIALIZED (
        SELECT DISTINCT m.event_id FROM keys k JOIN agency_public_event_members m USING (source_key)
        JOIN agency_public_events e ON e.id=m.event_id WHERE e.status IS NOT NULL
    ), nearby AS (
        SELECT DISTINCT e.id FROM workspaces w
        CROSS JOIN LATERAL incident_rule(w.settings) rule
        CROSS JOIN members m
        JOIN agency_public_events e ON e.status IS NOT NULL
          AND e.observed_during && tstzrange(m.observed_at-rule.time_window,m.observed_at+rule.time_window,'[]')
          AND ST_DWithin(e.location,m.geom::geography,rule.distance_m)
        WHERE w.slug=workspace_slug AND NOT EXISTS (SELECT FROM exact x WHERE x.event_id=e.id)
    )
    SELECT event_id,'member' FROM exact UNION ALL SELECT id,'space_time' FROM nearby;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION incident_move_public_event_links() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    WITH moved AS (
        DELETE FROM incident_public_event_links WHERE incident_id=NEW.id RETURNING event_id,decision,decided_at
    )
    INSERT INTO incident_public_event_links AS l (incident_id,event_id,decision,decided_at)
    SELECT NEW.merged_into,event_id,decision,decided_at FROM moved ORDER BY event_id
    ON CONFLICT (incident_id,event_id) DO UPDATE
    SET decision=excluded.decision, decided_at=excluded.decided_at
    WHERE (excluded.decided_at,excluded.decision='confirmed') > (l.decided_at,l.decision='confirmed');
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER incident_move_public_event_links AFTER UPDATE OF merged_into ON incidents
FOR EACH ROW WHEN (NEW.merged_into IS NOT NULL AND NEW.merged_into IS DISTINCT FROM OLD.merged_into)
EXECUTE FUNCTION incident_move_public_event_links();

-- +goose Down
DROP TRIGGER incident_move_public_event_links ON incidents;
DROP FUNCTION incident_move_public_event_links();
DROP FUNCTION incident_public_event_suggestions(text,text,bigint);
DROP FUNCTION incident_public_event_reviewable(text,text,bigint);
DROP TABLE incident_public_event_links, agency_public_event_successors,
    agency_public_event_members, agency_public_events, agency_public_feed;
