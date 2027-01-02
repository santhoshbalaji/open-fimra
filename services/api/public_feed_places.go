package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// The Fire Map's list of places gives the states and their districts by name
// and LGD code, with a rough box for each state. It holds no shapes.

type publicState struct {
	Code   string    `json:"code"`
	Name   string    `json:"name"`
	Bounds []float64 `json:"-"`
}

type publicDistrict struct {
	Code string
	Name string
}

type publicAreas struct {
	States []struct {
		Name   string    `json:"name"`
		Code   string    `json:"lgd_code"`
		Bounds []float64 `json:"map_bounds"`
	} `json:"states"`
	Registry string            `json:"district_registry_template"`
	Objects  map[string]string `json:"objects"`
}

var errPlacesUnavailable = problem(http.StatusServiceUnavailable,
	"The list of states from fimra.cloud could not be read. Check the internet connection, or type the state.")

// immutableJSON reads a file that never changes once published, once.
func (f *publicFeed) immutableJSON(ctx context.Context, file string, value any) error {
	if !immutablePublicationPath(file) {
		return errPlacesUnavailable
	}
	f.mu.Lock()
	if f.files == nil || len(f.files) > 64 {
		f.files = map[string][]byte{}
	}
	data, ok := f.files[file]
	f.mu.Unlock()
	if !ok {
		var raw json.RawMessage
		if err := f.readJSON(ctx, file, &raw); err != nil {
			return err
		}
		data = raw
		f.mu.Lock()
		f.files[file] = data
		f.mu.Unlock()
	}
	return json.Unmarshal(data, value)
}

func (f *publicFeed) areas(ctx context.Context) (publicAreas, error) {
	var areas publicAreas
	checkpoint, err := f.latest(ctx)
	if err != nil {
		return areas, err
	}
	err = f.immutableJSON(ctx, checkpoint.Areas, &areas)
	return areas, err
}

func (f *publicFeed) states(ctx context.Context) ([]publicState, error) {
	areas, err := f.areas(ctx)
	if err != nil {
		return nil, err
	}
	states := []publicState{}
	for _, s := range areas.States {
		if placeCode.MatchString(s.Code) && plainText(s.Name, 120) {
			states = append(states, publicState{Code: s.Code, Name: s.Name, Bounds: s.Bounds})
		}
	}
	return states, nil
}

// districts lists one state's districts and gives the state's box.
func (f *publicFeed) districts(ctx context.Context, code string) (publicState, []publicDistrict, error) {
	var state publicState
	areas, err := f.areas(ctx)
	if err != nil {
		return state, nil, err
	}
	for _, s := range areas.States {
		if s.Code == code {
			state = publicState{Code: s.Code, Name: s.Name, Bounds: s.Bounds}
		}
	}
	if state.Code == "" || !strings.Contains(areas.Registry, "{lgd}") {
		return state, nil, problem(http.StatusUnprocessableEntity, "Choose a state from the list.")
	}
	var registry struct {
		Places []struct {
			Name  string `json:"name"`
			Code  string `json:"lgd_code"`
			State string `json:"state_lgd_code"`
		} `json:"places"`
	}
	if err := f.immutableJSON(ctx, areas.Objects[strings.ReplaceAll(areas.Registry, "{lgd}", code)], &registry); err != nil {
		return state, nil, err
	}
	var list []publicDistrict
	for _, p := range registry.Places {
		if p.State == code && placeCode.MatchString(p.Code) && plainText(p.Name, 120) {
			list = append(list, publicDistrict{Code: p.Code, Name: p.Name})
		}
	}
	return state, list, nil
}

// placesOn is the Fire Map when this installation may read it.
func (a api) placesOn(ctx context.Context) (*publicFeed, error) {
	if a.fireMap == nil {
		return nil, nil
	}
	on, err := publicFeedOn(ctx, a.reader)
	if err != nil || !on {
		return nil, err
	}
	return a.fireMap, nil
}

// setupStates lists the states to choose from on the first setup screen.
func (a api) setupStates(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	feed, err := a.placesOn(ctx)
	if err != nil {
		a.setupError(w, err)
		return
	}
	states := []publicState{}
	if feed != nil {
		if states, err = feed.states(ctx); err != nil {
			a.logger.Warn("Could not read the Fire Map's list of states", "error", err)
			states = []publicState{}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"states": states})
}

// placeWorkspace gives a workspace its state from the Fire Map's list: the
// state's code for matching, its districts, and its box as the area until a
// state boundary is published.
func placeWorkspace(ctx context.Context, tx pgx.Tx, workspace pgtype.UUID, state publicState, districts []publicDistrict) error {
	if len(state.Bounds) != 4 || !(state.Bounds[0] < state.Bounds[2] && state.Bounds[1] < state.Bounds[3]) {
		return errors.New("the Fire Map gave no box for the state")
	}
	codes, names := make([]string, len(districts)), make([]string, len(districts))
	for i, d := range districts {
		codes[i], names[i] = d.Code, d.Name
	}
	_, err := tx.Exec(ctx, `
		WITH area AS (
			UPDATE workspaces SET settings = settings || jsonb_build_object('stateCode', $2::text),
				boundary = COALESCE(boundary, ST_Multi(ST_MakeEnvelope($3, $4, $5, $6, 4326))), updated_at = now()
			WHERE id = $1
		)
		INSERT INTO workspace_districts (workspace_id, code, name)
		SELECT $1, code, name FROM unnest($7::text[], $8::text[]) d(code, name)
		ON CONFLICT (workspace_id, code) DO UPDATE SET name = excluded.name`,
		workspace, state.Code, state.Bounds[0], state.Bounds[1], state.Bounds[2], state.Bounds[3], codes, names)
	if err != nil {
		return fmt.Errorf("save the state's districts: %w", err)
	}
	return nil
}

// loadDistricts reads the district list again, or for the first time when
// fimra.cloud could not be reached during setup.
func (a api) loadDistricts(w http.ResponseWriter, r *http.Request) {
	s, ok := a.setupAdmin(w, r)
	if !ok {
		return
	}
	var in struct {
		StateCode string `json:"stateCode"`
	}
	if !decodeJSON(w, r, 1024, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	feed, err := a.placesOn(ctx)
	if err != nil {
		a.unitsError(w, err)
		return
	}
	if feed == nil {
		writeError(w, http.StatusConflict, "Fire data from fimra.cloud is off, so the district list cannot be loaded.")
		return
	}
	var current *string
	var mapped bool
	if err := a.reader.QueryRow(ctx, `SELECT w.settings->>'stateCode', EXISTS (
			SELECT FROM units u WHERE u.hierarchy_id = $2 AND u.depth = 0 AND u.geom IS NOT NULL)
		FROM workspaces w WHERE w.id = $1`, s.workspaceID, s.hierarchyID).Scan(&current, &mapped); err != nil {
		a.unitsError(w, err)
		return
	}
	code := in.StateCode
	if current != nil {
		code = *current
	} else if mapped {
		writeError(w, http.StatusConflict, "This workspace has its own state boundary, so it needs no district list.")
		return
	}
	state, districts, err := feed.districts(ctx, code)
	if err != nil {
		a.unitsError(w, fromFeedError(err))
		return
	}
	caller := ctx.Value(identityKey{}).(identity)
	var tree unitTree
	err = pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		if err := placeWorkspace(ctx, tx, s.workspaceID, state, districts); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
			VALUES ($1, 'user', $2, 'unit.districts', 'workspace', $1::text, jsonb_build_object('districts', $3::int))`,
			s.workspaceID, caller.Subject, len(districts)); err != nil {
			return err
		}
		var err error
		tree, err = a.loadUnitTree(ctx, tx, s)
		return err
	})
	if err != nil {
		a.unitsError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tree.json())
}

func fromFeedError(err error) error {
	var p *apiProblem
	if errors.As(err, &p) {
		return err
	}
	return errPlacesUnavailable
}

type fireDataStatus struct {
	// Available is false when this server is set up without the Fire Map.
	Available bool       `json:"available"`
	On        bool       `json:"on"`
	NewestAt  *time.Time `json:"newestAt"`
	CheckedAt *time.Time `json:"checkedAt"`
	FailedAt  *time.Time `json:"failedAt"`
	Late      bool       `json:"late"`
	LateAfter int        `json:"lateAfterMinutes"`
	CanChange bool       `json:"canChange"`
}

// fireDataState tells every member how old the newest Fire Map data is.
func (a api) fireDataState(ctx context.Context, subject, slug string) (fireDataStatus, error) {
	status := fireDataStatus{Available: a.fireMap != nil}
	var member bool
	err := a.reader.QueryRow(ctx, `SELECT EXISTS (SELECT FROM role_assignments r JOIN workspaces w ON w.id = r.workspace_id
			JOIN users u ON u.id = r.user_id WHERE w.slug = $2 AND u.oidc_subject = $1),
		EXISTS (SELECT FROM role_assignments r JOIN workspaces w ON w.id = r.workspace_id JOIN users u ON u.id = r.user_id
			JOIN units root ON root.hierarchy_id = r.hierarchy_id AND root.current_path = r.unit_path AND root.depth = 0
			WHERE w.slug = $2 AND u.oidc_subject = $1 AND r.role_slug = 'state_admin'),
		COALESCE((SELECT enabled FROM install_public_feed), true)`, subject, slug).Scan(&member, &status.CanChange, &status.On)
	if err == nil && !member {
		err = pgx.ErrNoRows
	}
	if err != nil {
		return status, err
	}
	if a.fireMap == nil {
		status.On = false
		return status, nil
	}
	status.LateAfter = int(a.fireMap.stale / time.Minute)
	err = a.reader.QueryRow(ctx, `SELECT map_as_of, checked_at, failed_at FROM agency_public_feed WHERE base_url = $1`,
		a.fireMap.base.String()).Scan(&status.NewestAt, &status.CheckedAt, &status.FailedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return status, err
	}
	now := time.Now()
	if a.now != nil {
		now = a.now()
	}
	// Before the first read nothing is late yet, unless that read failed.
	if status.NewestAt == nil {
		status.Late = status.On && status.FailedAt != nil
	} else {
		status.Late = status.On && now.Sub(*status.NewestAt) > a.fireMap.stale
	}
	return status, nil
}

func (a api) fireData(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	caller := ctx.Value(identityKey{}).(identity)
	slug := chi.URLParam(r, "slug")
	status, err := a.fireDataState(ctx, caller.Subject, slug)
	if err != nil {
		a.writeProblem(w, err, "Workspace not found.", "Could not read the fire data status")
		return
	}
	if r.Method == http.MethodPut {
		var in struct {
			On bool `json:"on"`
		}
		if !decodeJSON(w, r, 256, &in) {
			return
		}
		if !status.CanChange {
			writeError(w, http.StatusForbidden, "A state administrator role at the workspace root is required.")
			return
		}
		if !status.Available {
			writeError(w, http.StatusConflict, "This server is set up without fimra.cloud data.")
			return
		}
		if _, err := a.reader.Exec(ctx, `
			WITH saved AS (
				INSERT INTO install_public_feed (enabled, changed_by) VALUES ($1, $2)
				ON CONFLICT (singleton) DO UPDATE SET enabled = excluded.enabled, changed_by = excluded.changed_by, changed_at = now()
			), stopped AS (
				UPDATE agency_public_feed SET fresh_until = NULL WHERE NOT $1
			)
			INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
			SELECT w.id, 'user', $2, 'fire_data.switch', 'installation', 'fire_map', jsonb_build_object('on', $1::boolean)
			FROM workspaces w WHERE w.slug = $3`, in.On, caller.Subject, slug); err != nil {
			a.writeProblem(w, err, "Workspace not found.", "Could not change the fire data setting")
			return
		}
		if status, err = a.fireDataState(ctx, caller.Subject, slug); err != nil {
			a.writeProblem(w, err, "Workspace not found.", "Could not read the fire data status")
			return
		}
	}
	writeJSON(w, http.StatusOK, status)
}
