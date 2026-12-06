package main

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

func (a api) reviewIncidentPublicEvent(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	id, err := strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
	event := chi.URLParam(r, "event")
	if err != nil || id < 1 || !publicEventID.MatchString(event) {
		writeError(w, 400, "Invalid incident or Fire Map event ID.")
		return
	}
	var in struct {
		Decision string `json:"decision"`
	}
	if !decodeNotificationInput(w, r, &in) || (in.Decision != "confirmed" && in.Decision != "rejected") {
		writeError(w, 400, "Choose confirm or reject.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	subject := ctx.Value(identityKey{}).(identity).Subject
	slug := chi.URLParam(r, "slug")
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
		var allowed, available bool
		err := tx.QueryRow(ctx, `SELECT incident_public_event_reviewable($1,$2,$3),
			EXISTS (SELECT FROM agency_public_events e WHERE e.id=$4 AND e.status IS NOT NULL AND (
				EXISTS (SELECT FROM incident_public_event_links l WHERE l.incident_id=$3 AND l.event_id=e.id)
				OR EXISTS (SELECT FROM incident_public_event_suggestions($1,$2,$3) s WHERE s.event_id=e.id)))`,
			subject, slug, id, event).Scan(&allowed, &available)
		if err != nil {
			return err
		}
		if !allowed {
			return problem(403, "A supervising officer role on every member alert is required.")
		}
		if !available {
			return problem(409, "This Fire Map event has changed. Refresh the incident and try again.")
		}
		action := "incident.public_event.confirm"
		if in.Decision == "rejected" {
			action = "incident.public_event.reject"
		}
		_, err = tx.Exec(ctx, `WITH saved AS (
			INSERT INTO incident_public_event_links (incident_id,event_id,decision)
			VALUES ($1,$2,$3)
			ON CONFLICT (incident_id,event_id) DO UPDATE SET decision=excluded.decision, decided_at=excluded.decided_at
			WHERE incident_public_event_links.decision <> excluded.decision
		)
		INSERT INTO audit_log (workspace_id,actor_kind,actor_id,action,target_type,target_id,details)
		VALUES ($4,'user',$5,$6,'incident',$1::text,jsonb_build_object('publicEventId',$2::text))`,
			id, event, in.Decision, workspace, subject, action)
		return err
	})
	if err != nil {
		a.writeProblem(w, err, "Incident not found.", "Could not review Fire Map event")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
