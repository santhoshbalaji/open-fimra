package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// An official message is a fire message from the Forest Survey of India that
// an officer types in with its number. It opens a case, or joins the case of
// the same fire, like a satellite hotspot in this workspace. The case shows
// the source and the number. Nothing here claims a live link to FSI.

var officialSources = map[string]string{"fsi": "Forest Survey of India"}

const officialMessageSQL = `
INSERT INTO detections (source, product, source_key, observed_at, geom, raw, workspace_id)
VALUES ($2, $3, $4, $5, ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON($6::text)), 4326), $7, $1)`

const officialRouteSQL = `
WITH inserted AS (
    SELECT id, observed_at, geom FROM detections
    WHERE workspace_id = $1 AND (source, product, source_key, observed_at) = ($2, $3, $4, $5)
      AND geom = ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON($6::text)), 4326) AND raw = $7::jsonb
),` + manualRouteSQL

type officialMessage struct {
	Source     string    `json:"source"`
	Number     string    `json:"number"`
	ReceivedAt time.Time `json:"receivedAt"`
	Latitude   *float64  `json:"latitude"`
	Longitude  *float64  `json:"longitude"`
	District   string    `json:"district"`
	Place      string    `json:"place"`
}

// officialMessageForm gives the choices for the form: who can send a
// message, and the state's districts when cases go by district.
func (a api) officialMessageForm(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	subject, slug := ctx.Value(identityKey{}).(identity).Subject, chi.URLParam(r, "slug")
	var officer bool
	var districts []string
	err := a.reader.QueryRow(ctx, `SELECT EXISTS (SELECT FROM alert_grants g WHERE g.workspace_id = w.id AND g.oidc_subject = $1 AND g.can_review),
			COALESCE((SELECT array_agg(d.name ORDER BY d.name) FROM workspace_districts d WHERE d.workspace_id = w.id), '{}')
		FROM workspaces w WHERE w.slug = $2`, subject, slug).Scan(&officer, &districts)
	if err == nil && !officer {
		err = problem(http.StatusForbidden, "Only officers who review cases can add official messages.")
	}
	if err != nil {
		a.writeProblem(w, err, "Workspace not found.", "Could not read the official message form")
		return
	}
	sources := []map[string]string{}
	for id, label := range officialSources {
		sources = append(sources, map[string]string{"id": id, "label": label})
	}
	writeJSON(w, http.StatusOK, map[string]any{"sources": sources, "districts": districts})
}

func (a api) addOfficialMessage(w http.ResponseWriter, r *http.Request) {
	var in officialMessage
	if !decodeJSON(w, r, 4<<10, &in) {
		return
	}
	in.Number = strings.Join(strings.Fields(in.Number), " ")
	in.Place = strings.Join(strings.Fields(in.Place), " ")
	label, known := officialSources[in.Source]
	switch {
	case !known:
		writeError(w, http.StatusUnprocessableEntity, "Choose who sent the message.")
		return
	case !plainText(in.Number, 80):
		writeError(w, http.StatusUnprocessableEntity, "Write the message number as it is on the message.")
		return
	case in.ReceivedAt.IsZero() || in.ReceivedAt.After(time.Now().Add(clockSkew)):
		writeError(w, http.StatusUnprocessableEntity, "Give the time of the fire in the message. It cannot be in the future.")
		return
	case in.Latitude == nil || in.Longitude == nil || *in.Latitude < -90 || *in.Latitude > 90 || *in.Longitude < -180 || *in.Longitude > 180:
		writeError(w, http.StatusUnprocessableEntity, "Give the position from the message as latitude and longitude.")
		return
	case in.Place != "" && !plainText(in.Place, 200):
		writeError(w, http.StatusUnprocessableEntity, "Write the place in up to 200 letters.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	subject, slug := ctx.Value(identityKey{}).(identity).Subject, chi.URLParam(r, "slug")
	key := in.Source + ":" + strings.ToUpper(in.Number)
	var alert, incident int64
	var members int
	err := pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		var workspaceID string
		var stateCode *string
		var listed, officer bool
		err := tx.QueryRow(ctx, `SELECT w.id::text, w.settings->>'stateCode', NOT EXISTS (
				SELECT FROM workspace_setup s JOIN units u ON u.hierarchy_id = s.hierarchy_id
				WHERE s.workspace_id = w.id AND u.depth = 0 AND u.geom IS NOT NULL),
			EXISTS (SELECT FROM alert_grants g WHERE g.workspace_id = w.id AND g.oidc_subject = $1 AND g.can_review)
			FROM workspaces w WHERE w.slug = $2`, subject, slug).Scan(&workspaceID, &stateCode, &listed, &officer)
		if err != nil {
			return err
		}
		if !officer {
			return problem(http.StatusForbidden, "Only officers who review cases can add official messages.")
		}
		var existing *int64
		if err := tx.QueryRow(ctx, `SELECT a.id FROM detections d JOIN alerts a ON (a.detection_id, a.observed_at) = (d.id, d.observed_at)
			WHERE (d.source, d.source_key) = ($1, $2) AND d.workspace_id = $3 LIMIT 1`, in.Source, key, workspaceID).Scan(&existing); err != nil &&
			!errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if existing != nil {
			return problem(http.StatusConflict, "Message "+in.Number+" is already in case "+strconv.FormatInt(*existing, 10)+".")
		}
		listed = listed && stateCode != nil
		if in.District != "" || listed {
			var district *string
			if err := tx.QueryRow(ctx, `SELECT code FROM workspace_districts WHERE workspace_id = $1 AND lower(name) = lower($2)`,
				workspaceID, strings.TrimSpace(in.District)).Scan(&district); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if district == nil && listed {
				return problem(http.StatusUnprocessableEntity, "Choose the district from the list, so the case reaches the right unit.")
			}
			if district != nil && stateCode != nil {
				if _, err := tx.Exec(ctx, `INSERT INTO detection_places (source_key, state_code, district_code, observed_at)
					VALUES ($1, $2, $3, $4) ON CONFLICT (source_key) DO UPDATE SET state_code = excluded.state_code,
					district_code = excluded.district_code, observed_at = excluded.observed_at`, key, *stateCode, *district, in.ReceivedAt); err != nil {
					return err
				}
			}
		}
		if _, err := tx.Exec(ctx, detectionWriteLock); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "SELECT ensure_detection_partition($1::date)", in.ReceivedAt.UTC()); err != nil {
			return err
		}
		point, _ := json.Marshal(map[string]any{"type": "Point", "coordinates": []float64{*in.Longitude, *in.Latitude}})
		raw, _ := json.Marshal(map[string]string{"externalAlertRef": in.Number, "officialSource": label, "place": in.Place})
		var inWorkspace bool
		var forestClass *string
		var routed *int64
		// The matching reads the message's district, so the record is saved
		// first. An official message always opens a case, also outside tree cover.
		if _, err := tx.Exec(ctx, officialMessageSQL, workspaceID, in.Source, "official-message", key, in.ReceivedAt,
			string(point), raw); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, officialRouteSQL, workspaceID, in.Source, "official-message", key, in.ReceivedAt,
			string(point), raw, true, nil).Scan(&inWorkspace, &forestClass, &routed); err != nil {
			return err
		}
		if !inWorkspace || routed == nil {
			return problem(http.StatusUnprocessableEntity, "This position is outside the workspace's area. Check the latitude and longitude.")
		}
		alert = *routed
		if err := tx.QueryRow(ctx, `SELECT m.incident_id, (SELECT count(*)::int FROM incident_members o WHERE o.incident_id = m.incident_id)
			FROM incident_members m WHERE m.alert_id = $1`, alert).Scan(&incident, &members); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
			VALUES ($1, 'user', $2, 'alert.official_message', 'alert', $3, jsonb_build_object('source', $4::text, 'number', $5::text))`,
			workspaceID, subject, strconv.FormatInt(alert, 10), in.Source, in.Number)
		return err
	})
	if err != nil {
		a.writeProblem(w, err, "Workspace not found.", "Could not save the official message")
		return
	}
	w.Header().Set("Location", "/api/v1/workspaces/"+slug+"/alerts/"+strconv.FormatInt(alert, 10))
	writeJSON(w, http.StatusCreated, map[string]any{"alertId": strconv.FormatInt(alert, 10), "incidentId": strconv.FormatInt(incident, 10),
		"joined": members > 1, "source": label, "number": in.Number})
}
