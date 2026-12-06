package main

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

const maxActiveOutcomes = 4096

type publicOutcome struct {
	Outcome    string `json:"outcome"`
	VerifiedOn string `json:"verified_on"`
	AreaClass  string `json:"area_class,omitempty"`
}

func (o publicOutcome) valid(today time.Time) bool {
	switch o.Outcome {
	case "vegetation_fire", "not_vegetation_fire", "agricultural_or_controlled", "unverified":
	default:
		return false
	}
	if day, err := time.Parse(time.DateOnly, o.VerifiedOn); err != nil || day.Year() < 1 ||
		o.VerifiedOn > today.UTC().Format(time.DateOnly) {
		return false
	}
	switch o.AreaClass {
	case "":
		return true
	case "under_1_ha", "1_to_under_10_ha", "10_to_under_100_ha", "100_ha_or_more":
		return o.Outcome == "vegetation_fire" || o.Outcome == "agricultural_or_controlled"
	default:
		return false
	}
}

func (a api) outcomeSharingSettings(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	var in struct {
		Enabled *bool `json:"enabled"`
	}
	if r.Method == http.MethodPut && (!decodeNotificationInput(w, r, &in) || in.Enabled == nil) {
		writeError(w, 400, "Choose whether to enable public outcome sharing.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	subject, slug := ctx.Value(identityKey{}).(identity).Subject, chi.URLParam(r, "slug")
	var result struct {
		Enabled          bool `json:"enabled"`
		ManagedElsewhere bool `json:"managed_elsewhere"`
	}
	err := pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		access, err := formAccess(ctx, tx, subject, slug)
		if err != nil {
			return err
		}
		if err := requireFormAdmin(access); err != nil {
			return err
		}
		query := "SELECT workspace_id::text FROM public_outcome_sharing"
		if in.Enabled != nil {
			query += " FOR UPDATE"
		}
		var owner *string
		if err := tx.QueryRow(ctx, query).Scan(&owner); err != nil {
			return err
		}
		result.Enabled = owner != nil && *owner == access.workspaceID
		result.ManagedElsewhere = owner != nil && !result.Enabled
		if in.Enabled == nil {
			return nil
		}
		if result.ManagedElsewhere {
			return problem(409, "Another workspace manages outcome sharing for this installation.")
		}
		if *in.Enabled == result.Enabled {
			return nil
		}
		if !*in.Enabled {
			_, err = tx.Exec(ctx, `UPDATE source_feedback_event_outcomes
				SET outcome=NULL, verified_on=NULL, area_class=NULL, changed_at=clock_timestamp() WHERE outcome IS NOT NULL`)
			if err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE public_outcome_sharing SET workspace_id=CASE WHEN $2 THEN $1::uuid END`,
			access.workspaceID, *in.Enabled); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO audit_log (workspace_id,actor_kind,actor_id,action,target_type,target_id,details)
			VALUES ($1,'user',$2,'public_outcome_sharing.settings','workspace',$1::uuid::text,jsonb_build_object('enabled',$3::boolean))`,
			access.workspaceID, subject, *in.Enabled)
		result.Enabled = *in.Enabled
		return err
	})
	if err != nil {
		a.writeProblem(w, err, "Workspace not found.", "Could not load or save outcome sharing settings")
		return
	}
	writeJSON(w, 200, result)
}

func (a api) incidentPublicOutcome(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	id, err := strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
	event := chi.URLParam(r, "event")
	if err != nil || id < 1 || !publicEventID.MatchString(event) || !strings.ContainsRune("AEIMQUY4", rune(event[len(event)-1])) {
		writeError(w, 400, "Invalid incident or Fire Map event ID.")
		return
	}
	var in publicOutcome
	save := r.Method == http.MethodPut
	if save && (!decodeNotificationInput(w, r, &in) || !in.valid(time.Now())) {
		writeError(w, 400, "Choose an outcome and provide a valid verification date and optional area class.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	subject, slug := ctx.Value(identityKey{}).(identity).Subject, chi.URLParam(r, "slug")
	err = pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		var workspace string
		if err := tx.QueryRow(ctx, `SELECT w.id::text FROM workspaces w WHERE w.slug=$2
			AND EXISTS (SELECT FROM incident_alert_roles($1,$2,$3))`, subject, slug, id).Scan(&workspace); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, incidentGroupingLock, workspace); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, publicEventLock); err != nil {
			return err
		}
		var owner *string
		if err := tx.QueryRow(ctx, "SELECT workspace_id::text FROM public_outcome_sharing FOR UPDATE").Scan(&owner); err != nil {
			return err
		}
		var allowed bool
		if err := tx.QueryRow(ctx, "SELECT incident_public_event_reviewable($1,$2,$3)", subject, slug, id).Scan(&allowed); err != nil {
			return err
		}
		if !allowed || owner == nil || *owner != workspace {
			return problem(403, "Outcome sharing must be enabled and a supervising officer role is required on all incident members.")
		}
		if !save {
			command, err := tx.Exec(ctx, `UPDATE source_feedback_event_outcomes SET outcome=NULL, verified_on=NULL,
				area_class=NULL, changed_at=clock_timestamp() WHERE event_id=$1 AND incident_id=$2 AND outcome IS NOT NULL`, event, id)
			if err != nil || command.RowsAffected() == 0 {
				return err
			}
			return auditPublicOutcome(ctx, tx, workspace, subject, id, event, "retract")
		}
		var decidedAt time.Time
		if err := tx.QueryRow(ctx, `SELECT l.decided_at FROM incident_public_event_links l
			JOIN agency_public_events e ON e.id=l.event_id AND e.status IS NOT NULL
			WHERE l.incident_id=$1 AND l.event_id=$2 AND l.decision='confirmed'`, id, event).Scan(&decidedAt); err == pgx.ErrNoRows {
			return problem(409, "Confirm the current Fire Map event link before sharing an outcome.")
		} else if err != nil {
			return err
		}
		var existing *int64
		var full bool
		if err := tx.QueryRow(ctx, `SELECT (SELECT incident_id FROM shareable_public_event_outcomes WHERE event_id=$1),
			EXISTS (SELECT FROM shareable_public_event_outcomes OFFSET $2)`, event, maxActiveOutcomes-1).Scan(&existing, &full); err != nil {
			return err
		}
		if existing != nil && *existing != id {
			return problem(409, "This installation already shares an outcome for this event from another incident.")
		}
		if existing == nil && full {
			return problem(409, "This installation has reached the active public outcome limit.")
		}
		command, err := tx.Exec(ctx, `INSERT INTO source_feedback_event_outcomes AS f
			(event_id,incident_id,link_decided_at,outcome,verified_on,area_class)
			VALUES ($1,$2,$3,$4,$5::text::date,NULLIF($6,''))
			ON CONFLICT (event_id) DO UPDATE SET incident_id=excluded.incident_id, link_decided_at=excluded.link_decided_at,
			outcome=excluded.outcome, verified_on=excluded.verified_on, area_class=excluded.area_class, changed_at=clock_timestamp()
			WHERE (f.incident_id,f.link_decided_at,f.outcome,f.verified_on,f.area_class) IS DISTINCT FROM
				(excluded.incident_id,excluded.link_decided_at,excluded.outcome,excluded.verified_on,excluded.area_class)`,
			event, id, decidedAt, in.Outcome, in.VerifiedOn, in.AreaClass)
		if err != nil || command.RowsAffected() == 0 {
			return err
		}
		return auditPublicOutcome(ctx, tx, workspace, subject, id, event, "share")
	})
	if err != nil {
		a.writeProblem(w, err, "Incident not found.", "Could not save the public event outcome")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func auditPublicOutcome(ctx context.Context, tx pgx.Tx, workspace, subject string, id int64, event, verb string) error {
	_, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id,actor_kind,actor_id,action,target_type,target_id,details)
		VALUES ($1,'user',$2,$3,'incident',$4::bigint::text,jsonb_build_object('publicEventId',$5::text))`,
		workspace, subject, "public_outcome_sharing."+verb, id, event)
	return err
}
