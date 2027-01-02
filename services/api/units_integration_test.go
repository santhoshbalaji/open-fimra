package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

// A department that chose only its state gets cases from a made-up Fire Map
// served here, then lists its units by district.
func TestUnitsFromListIntegration(t *testing.T) {
	ctx, pool := notificationTestDB(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	t.Setenv("FIMRA_INGEST_BOUNDS", "40.1,-30.9,40.9,-30.1")
	now := time.Now().UTC().Truncate(time.Minute)

	// The made-up Fire Map: an index that changes, and files that never do.
	var lock sync.Mutex
	files := map[string][]byte{}
	var requests []*http.Request
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		requests = append(requests, r)
		name := strings.TrimPrefix(r.URL.Path, "/published/")
		body, ok := files[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		if name == "latest.json" {
			tag := fmt.Sprintf(`"%x"`, sha256.Sum256(body))
			w.Header().Set("ETag", tag)
			if r.Header.Get("If-None-Match") == tag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
		_, _ = w.Write(body)
	}))
	defer server.Close()
	requestCount := func() int {
		lock.Lock()
		defer lock.Unlock()
		return len(requests)
	}
	store := func(name string, value any) {
		t.Helper()
		var data []byte
		if rows, ok := value.([]publishedObservation); ok {
			var buf bytes.Buffer
			gz := gzip.NewWriter(&buf)
			for _, row := range rows {
				if err := json.NewEncoder(gz).Encode(row); err != nil {
					t.Fatal(err)
				}
			}
			if err := gz.Close(); err != nil {
				t.Fatal(err)
			}
			data = buf.Bytes()
		} else if data, err = json.Marshal(value); err != nil {
			t.Fatal(err)
		}
		lock.Lock()
		defer lock.Unlock()
		files[name] = data
	}
	store("v/areas/areas/index.json", map[string]any{
		"states":                     []map[string]any{{"name": "Demo State", "lgd_code": "97", "map_bounds": []float64{40.1, -30.9, 40.9, -30.1}}},
		"district_registry_template": "areas/state/{lgd}/districts.json",
		"objects":                    map[string]string{"areas/state/97/districts.json": "v/areas/areas/state/97/districts.json"},
	})
	store("v/areas/areas/state/97/districts.json", map[string]any{"places": []map[string]any{
		{"name": "North Hills", "lgd_code": "9701", "state_lgd_code": "97"},
		{"name": "Middle Vale", "lgd_code": "9702", "state_lgd_code": "97"},
		{"name": "South Lake", "lgd_code": "9703", "state_lgd_code": "97"},
	}})
	store("events/changes/latest.json", map[string]any{"schema_version": 1, "epoch": "fixture", "floor": "1", "cursor": "1",
		"dossier": "https://fire-map.example.invalid/fires/", "checkpoints": []map[string]string{{"file": "v/seed/events/changes/checkpoint.json"}}})
	store("v/seed/events/changes/checkpoint.json", map[string]any{"schema_version": 1, "epoch": "fixture", "cursor": "1", "agency_events": "agency-events.ndjson.gz"})
	store("v/seed/events/changes/agency-events.ndjson.gz", []publishedObservation{})
	cycle := 0
	publish := func(asOf time.Time, rows ...publishedObservation) {
		t.Helper()
		cycle++
		name := "v/" + strconv.Itoa(cycle) + "/agency-observations.ndjson.gz"
		store(name, rows)
		store("latest.json", map[string]any{"map_as_of": asOf, "agency_observations": name, "areas": "v/areas/areas/index.json"})
	}
	point := func(lon, lat float64, at time.Time, district string) publishedObservation {
		o := firms.Observation{Latitude: lat, Longitude: lon, ObservedAt: at, Satellite: "N20", Instrument: "VIIRS"}
		return publishedObservation{Schema: 1, Observation: o, Source: firms.Source, Product: "VIIRS_NOAA20_NRT",
			SourceKey: o.SourceKey(firms.Source, "VIIRS_NOAA20_NRT"), State: "97", District: district}
	}
	base, err := url.Parse(server.URL + "/published/")
	if err != nil {
		t.Fatal(err)
	}
	feed := &publicFeed{base: base, stale: 30 * time.Minute, client: server.Client()}
	poll := func() error {
		t.Helper()
		return feed.poll(ctx, tx, now)
	}

	// A workspace as the first setup screen leaves it, with only a state.
	suffix := strings.ToLower(strconv.FormatInt(now.UnixNano(), 36))
	slug := "units-list-" + suffix
	var workspaceID, hierarchyID string
	if err := tx.QueryRow(ctx, `WITH w AS (
			INSERT INTO workspaces (slug, name, settings) VALUES ($1, 'Demo State forests', '{"nearEdgeMetres": 500, "areaMarginMetres": 5000}') RETURNING id
		), h AS (
			INSERT INTO hierarchies (workspace_id, slug, name, kind) SELECT id, 'territorial', 'Territorial', 'territorial' FROM w RETURNING id, workspace_id
		), s AS (
			INSERT INTO workspace_setup (workspace_id, mode, hierarchy_id) SELECT workspace_id, 'state', id FROM h
		)
		SELECT workspace_id::text, id::text FROM h`, slug).Scan(&workspaceID, &hierarchyID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `
		WITH levels AS (
			INSERT INTO hierarchy_levels (hierarchy_id, depth, slug, labels) VALUES
				($1, 0, 'state', '{"en":"State"}'), ($1, 1, 'division', '{"en":"Division"}'), ($1, 2, 'range', '{"en":"Range"}')
		), root AS (
			INSERT INTO units (hierarchy_id, depth, code, name, path, valid_from) VALUES ($1, 0, '97', 'Demo State', '97', '-infinity')
		), people AS (
			INSERT INTO users (oidc_subject, username, display_name) VALUES ($2 || 'admin', 'admin-' || $2, 'Demo Admin')
			RETURNING id
		)
		INSERT INTO role_assignments (user_id, workspace_id, hierarchy_id, unit_path, role_slug)
		SELECT id, $3, $1, '97', 'state_admin' FROM people`, hierarchyID, suffix, workspaceID); err != nil {
		t.Fatal(err)
	}
	publish(now)
	state, districts, err := feed.districts(ctx, "97")
	if err != nil || state.Name != "Demo State" || len(districts) != 3 {
		t.Fatalf("districts from the Fire Map: %+v %+v %v", state, districts, err)
	}
	var id pgtype.UUID
	if err := id.Scan(workspaceID); err != nil {
		t.Fatal(err)
	}
	if err := placeWorkspace(ctx, tx, id, state, districts); err != nil {
		t.Fatal(err)
	}

	clock := now
	request := notificationRequests(t, api{reader: tx, logger: slog.Default(), fireMap: feed,
		now: func() time.Time { return clock }}.handler, suffix, "")
	path := "/api/v1/workspaces/" + slug
	call := func(method, route, body string, status int, result any) {
		t.Helper()
		w := request("admin", method, path+route, body)
		if w.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", method, route, w.Code, status, w.Body)
		}
		if result != nil {
			if err := json.Unmarshal(w.Body.Bytes(), result); err != nil {
				t.Fatal(err)
			}
		}
	}
	type caseRow struct {
		id               int64
		queue, unit      string
		reason, incident string
		waits            string
	}
	caseOf := func(key string) caseRow {
		t.Helper()
		var c caseRow
		if err := tx.QueryRow(ctx, `SELECT a.id, a.queue, COALESCE(a.unit_path::text, ''), COALESCE(a.triage_reason, ''),
				COALESCE((SELECT m.incident_id::text FROM incident_members m WHERE m.alert_id = a.id), ''),
				COALESCE(m.beat_paths->$3->>0, '')
			FROM alerts a JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
			JOIN detection_matches m ON (m.workspace_id, m.detection_id, m.observed_at) = (a.workspace_id, a.detection_id, a.observed_at)
			WHERE a.workspace_id = $1 AND d.source_key = $2`, workspaceID, key, hierarchyID).Scan(&c.id, &c.queue, &c.unit, &c.reason, &c.incident, &c.waits); err != nil {
			t.Fatalf("case for %s: %v", key, err)
		}
		return c
	}

	step := func(name string, run func(t *testing.T)) {
		t.Helper()
		if !t.Run(name, run) {
			t.FailNow()
		}
	}

	step("first case with only a state chosen", func(t *testing.T) {
		var status fireDataStatus
		call(http.MethodGet, "/fire-data", "", http.StatusOK, &status)
		if !status.On || status.Late || status.NewestAt != nil {
			t.Fatalf("before the first read nothing is late: %+v", status)
		}
		first := point(40.31, -30.21, now.Add(-20*time.Minute), "9701")
		publish(now, first)
		if err := poll(); err != nil || !feed.preferred(ctx, tx) {
			t.Fatalf("fresh feed: %v", err)
		}
		if c := caseOf(first.SourceKey); c.queue != "unit" || c.unit != "97" {
			t.Fatalf("the whole state is one unit until units are listed: %+v", c)
		}
		lock.Lock()
		for _, r := range requests {
			if r.UserAgent() != publicFeedUserAgent || r.URL.RawQuery != "" {
				t.Errorf("requests name only the software: %q %q", r.UserAgent(), r.URL.RawQuery)
			}
		}
		lock.Unlock()
		before := requestCount()
		if err := poll(); err != nil {
			t.Fatal(err)
		}
		lock.Lock()
		reads := 0
		for _, r := range requests {
			if strings.HasSuffix(r.URL.Path, "/agency-observations.ndjson.gz") {
				reads++
			}
		}
		asked := requests[before].Header.Get("If-None-Match")
		lock.Unlock()
		if asked == "" || reads != 1 {
			t.Fatalf("an unchanged index is asked for with its tag and its files are not read again: %q, %d reads", asked, reads)
		}
	})

	step("units from a pasted list", func(t *testing.T) {
		var checked struct{ Rows []checkedUnit }
		sheet := `{"rows":[` +
			`{"name":"Hill Division","level":"Division","districts":"North Hills, Middle Vale"},` +
			`{"name":"Lake Division","level":"division","districts":"South Lake"},` +
			`{"name":"Hill One","level":"Range","parent":"Hill Division","districts":"North Hills; Middle Vale"},` +
			`{"name":"Hill Two","level":"Range","parent":"Hill Division","districts":"Middle Vale"},` +
			`{"name":"Spare Range","level":"Range","parent":"Lake Division"},` +
			`{"name":"Lost Range","level":"Range","parent":"Hill Division","districts":"Nort Hills"},` +
			`{"name":"Cloud Range","level":"Circle","parent":"Hill Division"}]}`
		call(http.MethodPost, "/units/check", sheet, http.StatusOK, &checked)
		if len(checked.Rows) != 7 || len(checked.Rows[0].Problems) != 0 || len(checked.Rows[2].Problems) != 0 ||
			checked.Rows[5].Problems[0] != "Nort Hills is not a district of Demo State. Check the spelling." ||
			checked.Rows[6].Problems[0] != "Choose the level: Division, Range." {
			t.Fatalf("check: %+v", checked.Rows)
		}
		var added struct {
			Units   []listedUnit
			Skipped []checkedUnit
		}
		call(http.MethodPost, "/units/batch", sheet, http.StatusOK, &added)
		if len(added.Units) != 6 || len(added.Skipped) != 2 {
			t.Fatalf("batch: %d units, %d skipped", len(added.Units), len(added.Skipped))
		}
		byName := map[string]listedUnit{}
		for _, u := range added.Units {
			byName[u.Name] = u
		}
		if u := byName["Hill One"]; u.Path != "97.hill_division.hill_one" || len(u.Districts) != 2 {
			t.Fatalf("Hill One: %+v", u)
		}
		call(http.MethodPost, "/units", `{"name":"Hill One","level":"Range","parent":"Hill Division"}`, http.StatusUnprocessableEntity, nil)
	})

	var shared caseRow
	step("hotspots go to the unit of their district", func(t *testing.T) {
		north := point(40.32, -30.22, now.Add(-15*time.Minute), "9701")
		middle := point(40.52, -30.52, now.Add(-15*time.Minute), "9702")
		publish(now, north, middle)
		if err := poll(); err != nil {
			t.Fatal(err)
		}
		if c := caseOf(north.SourceKey); c.queue != "unit" || c.unit != "97.hill_division.hill_one" {
			t.Fatalf("a district with one range goes to that range: %+v", c)
		}
		shared = caseOf(middle.SourceKey)
		if shared.queue != "triage" || shared.unit != "" || shared.waits != "97.hill_division" || shared.reason != "shared_district" {
			t.Fatalf("a shared district waits under Needs a unit at the division: %+v", shared)
		}
		var choices []struct {
			ID, Name  string
			Suggested bool
		}
		call(http.MethodGet, "/alerts/"+strconv.FormatInt(shared.id, 10)+"/assignment", "", http.StatusOK, &choices)
		var suggested []string
		unit := ""
		for _, c := range choices {
			if c.Suggested {
				suggested = append(suggested, c.Name)
				if c.Name == "Hill Two" {
					unit = c.ID
				}
			}
		}
		if strings.Join(suggested, ",") != "Hill One,Hill Two" {
			t.Fatalf("both ranges of the district come first: %+v", choices)
		}
		call(http.MethodPost, "/alerts/"+strconv.FormatInt(shared.id, 10)+"/assignment",
			`{"unitId":"`+unit+`","reason":"Hill Two covers this part of Middle Vale."}`, http.StatusOK, nil)
		if c := caseOf(middle.SourceKey); c.queue != "unit" || c.unit != "97.hill_division.hill_two" {
			t.Fatalf("one press gives the case to the range: %+v", c)
		}
	})

	step("own key and the Fire Map make one case", func(t *testing.T) {
		own := point(40.33, -30.23, now.Add(-10*time.Minute), "9701")
		counts, err := runIngest(ctx, tx, ingestRun{Source: own.Source, Product: own.Product},
			func(context.Context) ([]firms.Observation, error) { return []firms.Observation{own.Observation}, nil })
		if err != nil || counts.Inserted != 1 {
			t.Fatalf("own key: %+v %v", counts, err)
		}
		var waiting int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM alerts a JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
			WHERE a.workspace_id = $1 AND d.source_key = $2`, workspaceID, own.SourceKey).Scan(&waiting); err != nil || waiting != 0 {
			t.Fatalf("a record without a district waits for the Fire Map: %d %v", waiting, err)
		}
		publish(now, own)
		if err := poll(); err != nil {
			t.Fatal(err)
		}
		var cases, receipts int
		if err := tx.QueryRow(ctx, `SELECT
				(SELECT count(*) FROM alerts a JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
				 WHERE a.workspace_id = $1 AND d.source_key = $2),
				(SELECT count(*) FROM detections WHERE source = 'fire_map' AND source_key = $2)`,
			workspaceID, own.SourceKey).Scan(&cases, &receipts); err != nil || cases != 1 || receipts != 1 {
			t.Fatalf("one case from two copies: cases=%d receipts=%d %v", cases, receipts, err)
		}
		if c := caseOf(own.SourceKey); c.unit != "97.hill_division.hill_one" {
			t.Fatalf("the waiting record found its range: %+v", c)
		}
	})

	step("an official message joins the case of the same fire", func(t *testing.T) {
		north := caseOf(point(40.32, -30.22, now.Add(-15*time.Minute), "9701").SourceKey)
		message := `{"source":"fsi","number":"FSI/97/0042","receivedAt":"` + now.Add(-5*time.Minute).Format(time.RFC3339) +
			`","latitude":-30.2205,"longitude":40.3205,"district":"North Hills","place":"Near the hill road"}`
		var saved struct {
			AlertID, IncidentID, Source, Number string
			Joined                              bool
		}
		var form struct {
			Sources   []map[string]string
			Districts []string
		}
		call(http.MethodGet, "/official-messages", "", http.StatusOK, &form)
		if len(form.Sources) != 1 || form.Sources[0]["label"] != "Forest Survey of India" || strings.Join(form.Districts, ",") != "Middle Vale,North Hills,South Lake" {
			t.Fatalf("form choices: %+v", form)
		}
		call(http.MethodPost, "/official-messages", message, http.StatusCreated, &saved)
		if !saved.Joined || saved.IncidentID != north.incident || saved.Source != "Forest Survey of India" || saved.Number != "FSI/97/0042" {
			t.Fatalf("official message: %+v, want incident %s", saved, north.incident)
		}
		call(http.MethodPost, "/official-messages", message, http.StatusConflict, nil)
		call(http.MethodPost, "/official-messages", strings.NewReplacer("North Hills", "", "0042", "0043").Replace(message), http.StatusUnprocessableEntity, nil)
	})

	step("closing and moving say what to do first", func(t *testing.T) {
		var tree struct{ Units []listedUnit }
		call(http.MethodGet, "/units", "", http.StatusOK, &tree)
		ids := map[string]string{}
		for _, u := range tree.Units {
			ids[u.Name] = u.ID
		}
		problemOf := func(method, route, body string) string {
			t.Helper()
			w := request("admin", method, path+route, body)
			var p struct{ Error string }
			_ = json.Unmarshal(w.Body.Bytes(), &p)
			if w.Code != http.StatusConflict {
				t.Fatalf("%s: got %d %s", route, w.Code, w.Body)
			}
			return p.Error
		}
		if got := problemOf(http.MethodPost, "/units/"+ids["Lake Division"]+"/close", ""); got != "Move or close the units under Lake Division first: Spare Range." {
			t.Fatal(got)
		}
		if got := problemOf(http.MethodPost, "/units/"+ids["Hill Two"]+"/close", ""); got != "Give its 1 open case to another unit, or finish it, first." {
			t.Fatal(got)
		}
		if got := problemOf(http.MethodPut, "/units/"+ids["Hill One"], `{"parentPath":"97.lake_division"}`); !strings.HasPrefix(got, "Hill One already has cases") {
			t.Fatal(got)
		}
		call(http.MethodPut, "/units/"+ids["Spare Range"], `{"parentPath":"97.hill_division","name":"Spare Hill Range"}`, http.StatusOK, &tree)
		call(http.MethodPost, "/units/"+ids["Lake Division"]+"/close", "", http.StatusOK, &tree)
		for _, u := range tree.Units {
			if u.Name == "Lake Division" || u.Name == "Spare Hill Range" && u.Path != "97.hill_division.spare_range" {
				t.Fatalf("after the move and close: %+v", tree.Units)
			}
		}
	})

	step("a late Fire Map lets the department's own sources take over", func(t *testing.T) {
		var status fireDataStatus
		call(http.MethodGet, "/fire-data", "", http.StatusOK, &status)
		if !status.On || status.Late || status.NewestAt == nil || !status.CanChange {
			t.Fatalf("fresh: %+v", status)
		}
		publish(now.Add(-2 * time.Hour))
		if err := poll(); err == nil || feed.preferred(ctx, tx) {
			t.Fatalf("a stale index must not count as fresh: %v", err)
		}
		clock = now.Add(45 * time.Minute)
		call(http.MethodGet, "/fire-data", "", http.StatusOK, &status)
		if !status.Late || status.FailedAt == nil || status.LateAfter != 30 {
			t.Fatalf("late: %+v", status)
		}
		clock = now
	})

	step("switched off, nothing is asked", func(t *testing.T) {
		publish(now)
		if err := poll(); err != nil || !feed.preferred(ctx, tx) {
			t.Fatalf("back again: %v", err)
		}
		var status fireDataStatus
		call(http.MethodPut, "/fire-data", `{"on":false}`, http.StatusOK, &status)
		if status.On || status.Late || feed.preferred(ctx, tx) {
			t.Fatalf("off: %+v", status)
		}
		before := requestCount()
		if err := poll(); err != nil || requestCount() != before {
			t.Fatalf("an office that is off asks nothing: %v, %d requests", err, requestCount()-before)
		}
		var states struct{ States []publicState }
		w := request("admin", http.MethodGet, "/api/v1/setup/states", "")
		if err := json.Unmarshal(w.Body.Bytes(), &states); err != nil || len(states.States) != 0 || requestCount() != before {
			t.Fatalf("the state list is not read either: %s", w.Body)
		}
		call(http.MethodPost, "/units/districts", `{}`, http.StatusConflict, nil)
	})
}
