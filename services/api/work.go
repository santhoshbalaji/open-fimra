package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
)

//go:embed work.sql
var workTailSQL string

var workSQL = hotspotsSQL + workTailSQL

// work answers the map panel: the hotspots of a window in a unit, the open
// cases by work list, and both for each unit one level down.
func (a api) work(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	f, err := readHotspotFilter(r.URL.Query())
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	caller := r.Context().Value(identityKey{}).(identity)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var allowed bool
	var result json.RawMessage
	err = a.reader.QueryRow(ctx, workSQL, caller.Subject, chi.URLParam(r, "slug"),
		f.start, f.end, f.path, f.classes, f.large).Scan(&allowed, &result)
	if err != nil {
		a.logger.Error("Could not read the map panel", "error", err)
		writeError(w, http.StatusInternalServerError, "Could not load the map panel.")
		return
	}
	if !allowed {
		writeError(w, http.StatusForbidden, "A role in this workspace is required.")
		return
	}
	writeJSON(w, http.StatusOK, result)
}
