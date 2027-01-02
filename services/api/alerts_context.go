package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

//go:embed alerts_context.sql
var alertContextSQL string

// alertContext answers the case panel's satellite passes, past seasons and pictures.
func (a api) alertContext(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	id, err := strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
	if err != nil || id < 1 {
		writeError(w, 400, "Invalid case ID.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var result json.RawMessage
	err = a.reader.QueryRow(ctx, alertContextSQL, ctx.Value(identityKey{}).(identity).Subject, chi.URLParam(r, "slug"), id).Scan(&result)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, 404, "Case not found.")
	case err != nil:
		a.logger.Error("Could not read the case context", "error", err)
		writeError(w, 500, "Could not load the case's satellite passes.")
	default:
		writeJSON(w, 200, result)
	}
}

type caseSettings struct {
	NewCasesTo      string `json:"newCasesTo"`
	OutsidePictures *bool  `json:"outsidePictures"`
}

// caseSettings reads or changes who accepts new cases first and whether maps
// may show pictures from outside services.
func (a api) caseSettings(w http.ResponseWriter, r *http.Request) {
	workspace, ok := a.layerAdmin(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	if r.Method == http.MethodPut {
		var input caseSettings
		if !decodeDispatchInput(w, r, &input) {
			return
		}
		if (input.NewCasesTo != "range" && input.NewCasesTo != "division") || input.OutsidePictures == nil {
			writeError(w, 400, "Choose range or division, and whether to show outside pictures.")
			return
		}
		_, err := a.reader.Exec(ctx, `
WITH changed AS (
    UPDATE workspaces SET new_cases_to = $2, outside_pictures = $3, updated_at = now() WHERE id = $1 RETURNING id
)
INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
SELECT id, 'user', $4, 'workspace.case_settings', 'workspace', id::text,
       jsonb_build_object('newCasesTo', $2::text, 'outsidePictures', $3::boolean) FROM changed`,
			workspace, input.NewCasesTo, *input.OutsidePictures, ctx.Value(identityKey{}).(identity).Subject)
		if err != nil {
			a.logger.Error("Could not save case settings", "error", err)
			writeError(w, 500, "Could not save the settings.")
			return
		}
	}
	var out caseSettings
	out.OutsidePictures = new(bool)
	if err := a.reader.QueryRow(ctx, `SELECT new_cases_to, outside_pictures FROM workspaces WHERE id = $1`, workspace).
		Scan(&out.NewCasesTo, out.OutsidePictures); err != nil {
		a.logger.Error("Could not read case settings", "error", err)
		writeError(w, 500, "Could not load the settings.")
		return
	}
	writeJSON(w, 200, out)
}
