-- +goose Up
CREATE TABLE public_outcome_sharing (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    workspace_id uuid REFERENCES workspaces ON DELETE SET NULL,
    sequence bigint NOT NULL DEFAULT 0 CHECK (sequence >= 0)
);
INSERT INTO public_outcome_sharing DEFAULT VALUES;

-- An installation can make one statement per public event. Keep a retraction
-- even if the incident is deleted so the next snapshot can withdraw it.
CREATE TABLE source_feedback_event_outcomes (
    event_id text PRIMARY KEY REFERENCES agency_public_events,
    incident_id bigint REFERENCES incidents ON DELETE SET NULL,
    link_decided_at timestamptz,
    outcome text CHECK (outcome IN ('vegetation_fire', 'not_vegetation_fire', 'agricultural_or_controlled', 'unverified')),
    verified_on date CHECK (verified_on BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
    area_class text CHECK (area_class IN ('under_1_ha', '1_to_under_10_ha', '10_to_under_100_ha', '100_ha_or_more')),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((outcome IS NULL) = (verified_on IS NULL)),
    CHECK (outcome IS NULL OR link_decided_at IS NOT NULL),
    CHECK (area_class IS NULL OR (outcome IS NOT NULL AND outcome IN ('vegetation_fire', 'agricultural_or_controlled')))
);

CREATE VIEW shareable_public_event_outcomes AS
SELECT f.event_id, f.incident_id, f.outcome, f.verified_on, f.area_class
FROM source_feedback_event_outcomes f
JOIN incidents i ON i.id=f.incident_id AND i.merged_into IS NULL
JOIN public_outcome_sharing s ON s.workspace_id=i.workspace_id
JOIN incident_public_event_links l ON l.incident_id=i.id AND l.event_id=f.event_id
    AND l.decision='confirmed' AND l.decided_at=f.link_decided_at
-- A catalogue checkpoint can omit an out-of-scope event. Keep its outcome
-- while the exact confirmed link still exists.
WHERE f.outcome IS NOT NULL;

-- +goose Down
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT FROM source_feedback_event_outcomes)
       OR EXISTS (SELECT FROM public_outcome_sharing WHERE workspace_id IS NOT NULL OR sequence > 0) THEN
        RAISE EXCEPTION 'Downgrading would discard public outcome sharing history.';
    END IF;
END;
$$;
-- +goose StatementEnd
DROP VIEW shareable_public_event_outcomes;
DROP TABLE source_feedback_event_outcomes, public_outcome_sharing;
