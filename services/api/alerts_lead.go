package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

//go:embed alerts_lead.sql
var leadChoicesSQL string

type leadChoice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type leadRequest struct {
	UserID string `json:"userId"`
	Note   string `json:"note"`
}

// alertLead lists the people who can lead a case and records the one chosen.
// Choosing the lead also records the Assigned step when the case waits for it.
func (a api) alertLead(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	id, err := strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
	if err != nil || id < 1 {
		writeError(w, 400, "Invalid case ID.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	subject := ctx.Value(identityKey{}).(identity).Subject
	slug := chi.URLParam(r, "slug")
	var result json.RawMessage
	if r.Method == http.MethodGet {
		err = a.reader.QueryRow(ctx, leadChoicesSQL, subject, slug, id).Scan(&result)
	} else {
		var input leadRequest
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
			writeError(w, 400, "Choose a person to lead this case.")
			return
		}
		input.Note = strings.TrimSpace(input.Note)
		if input.UserID == "" || utf8.RuneCountInString(input.Note) > 500 || strings.ContainsRune(input.Note, 0) {
			writeError(w, 400, "Choose a person and write a note of up to 500 characters.")
			return
		}
		err = pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
			return setAlertLead(ctx, tx, subject, slug, id, input, &result)
		})
	}
	var problem *stepError
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, 404, "Case not found.")
	case errors.As(err, &problem):
		writeError(w, problem.status, problem.message)
	case err != nil:
		a.logger.Error("Could not process the case lead", "error", err)
		writeError(w, 500, "Could not load or save the lead.")
	default:
		writeJSON(w, 200, result)
	}
}

func setAlertLead(ctx context.Context, tx pgx.Tx, subject, slug string, id int64, in leadRequest, result *json.RawMessage) error {
	var allowed, assigns bool
	err := tx.QueryRow(ctx, `
SELECT EXISTS (SELECT FROM alert_grants g WHERE g.oidc_subject = $1 AND g.slug = $2 AND can_dispatch_alert(a, g)),
       EXISTS (SELECT FROM alert_moves($1, $2, $3) m WHERE m.step = 'assigned')
FROM workflow_instances i JOIN alerts a ON a.id = i.alert_id
WHERE i.alert_id = $3 AND EXISTS (SELECT FROM alert_roles($1, $2, $3))
FOR UPDATE OF i`, subject, slug, id).Scan(&allowed, &assigns)
	if err != nil {
		return err
	}
	if !allowed && !assigns {
		return &stepError{http.StatusForbidden, "An officer in this area must choose the lead."}
	}
	var raw json.RawMessage
	if err := tx.QueryRow(ctx, leadChoicesSQL, subject, slug, id).Scan(&raw); err != nil {
		return err
	}
	var people []leadChoice
	if err := json.Unmarshal(raw, &people); err != nil {
		return err
	}
	var chosen *leadChoice
	for i := range people {
		if people[i].ID == in.UserID {
			chosen = &people[i]
		}
	}
	if chosen == nil {
		return &stepError{http.StatusUnprocessableEntity, "Choose someone on the duty list or in this case's units."}
	}
	err = tx.QueryRow(ctx, `
WITH setter AS (
    SELECT id, display_name FROM users WHERE oidc_subject = $1
), added AS (
    INSERT INTO alert_leads (alert_id, user_id, note, set_by)
    SELECT $2, $3::uuid, $4, id FROM setter
    RETURNING set_at
), audited AS (
    INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
    SELECT a.workspace_id, 'user', $1, 'alert.lead', 'alert', a.id::text,
           jsonb_build_object('userId', $3::text, 'note', $4::text)
    FROM alerts a WHERE a.id = $2
)
SELECT jsonb_build_object('id', $3::text, 'name', $5::text, 'note', $4::text, 'at', added.set_at, 'by', setter.display_name)
FROM added CROSS JOIN setter`, subject, id, in.UserID, in.Note, chosen.Name).Scan(result)
	if err != nil || !assigns {
		return err
	}
	note := "Lead: " + chosen.Name
	if in.Note != "" {
		note += ". " + in.Note
	}
	// A step that cannot be recorded yet, such as one waiting for a form, leaves the lead in place.
	var step json.RawMessage
	var problem *stepError
	if err := recordStep(ctx, tx, subject, slug, id, stepRequest{Step: "assigned", Note: note}, &step); err != nil && !errors.As(err, &problem) {
		return err
	}
	return nil
}
