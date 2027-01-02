package main

import (
	"context"
	"crypto"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

// The map panel, its work lists and the Cases table count from the same query, and a case's lead comes from the unit's people.
func TestWorkIntegration(t *testing.T) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		t.Skip("Run make api-test-integration.")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, loadConfig().databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	suffix, slug, prefix := loadSeedCopy(t, ctx, tx)
	now := time.Now().UTC().Truncate(time.Minute)
	key, signer := testSigner(t)
	const issuer, audience = "https://issuer.invalid", "open-fimra-api"
	auth := authenticator{issuers: map[string]bool{issuer: true}, verifier: oidc.NewVerifier(issuer,
		&oidc.StaticKeySet{PublicKeys: []crypto.PublicKey{&key.PublicKey}}, &oidc.Config{ClientID: audience})}
	handler := api{reader: tx, feedDB: tx, logger: slog.Default()}.handler(auth, devOrigins)
	base := "/api/v1/workspaces/" + slug
	call := func(method, path, subject string, input any, status int) []byte {
		t.Helper()
		body, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(method, base+path, strings.NewReader(string(body)))
		token := signedToken(t, signer, jwt.Claims{Issuer: issuer, Subject: prefix + subject,
			Audience: jwt.Audience{audience}, Expiry: jwt.NewNumericDate(now.Add(5 * time.Minute))})
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s as %s: got %d, want %d: %s", method, path, subject, w.Code, status, w.Body)
		}
		return w.Body.Bytes()
	}
	source := "work_" + suffix
	observations := []firms.Observation{
		{Satellite: "N", Instrument: "VIIRS", Longitude: 86.591907, Latitude: 16.338721, ObservedAt: now.Add(-3 * time.Hour)},
		{Satellite: "N", Instrument: "VIIRS", Longitude: 86.558840, Latitude: 16.418379, ObservedAt: now.Add(-20 * time.Minute)},
		{Satellite: "N", Instrument: "VIIRS", Longitude: 86.591907, Latitude: 16.338721, ObservedAt: now.Add(-50 * time.Hour)},
	}
	ingest := func(list ...firms.Observation) {
		t.Helper()
		if _, err := runIngest(ctx, tx, ingestRun{Source: source, Product: demoProduct},
			func(context.Context) ([]firms.Observation, error) { return list, nil }); err != nil {
			t.Fatal(err)
		}
	}
	ingest(observations...)

	type panel struct {
		Hotspots int            `json:"hotspots"`
		Open     int            `json:"open"`
		Buckets  map[string]int `json:"buckets"`
		Units    []struct {
			Path string `json:"path"`
			Open int    `json:"open"`
		} `json:"units"`
		Cases []struct {
			ID     string  `json:"id"`
			Bucket *string `json:"bucket"`
		} `json:"cases"`
		Unit       *struct{ Bounds []float64 } `json:"unit"`
		NewCasesTo string                      `json:"newCasesTo"`
	}
	window := url.Values{"from": {now.Add(-24 * time.Hour).Format(time.RFC3339)}, "to": {now.Format(time.RFC3339)}}
	work := func(subject string, extra url.Values) panel {
		t.Helper()
		query := url.Values{}
		for key, value := range window {
			query[key] = value
		}
		for key, value := range extra {
			query[key] = value
		}
		var out panel
		if err := json.Unmarshal(call("GET", "/work?"+query.Encode(), subject, nil, 200), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	listed := func(subject string, query url.Values) []string {
		t.Helper()
		var page struct {
			Items []struct {
				ID string `json:"id"`
			} `json:"items"`
		}
		if err := json.Unmarshal(call("GET", "/alerts?"+query.Encode(), subject, nil, 200), &page); err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, item := range page.Items {
			ids = append(ids, item.ID)
		}
		return ids
	}

	state := work("a1", nil)
	if state.Hotspots != 2 || state.Open != 3 || len(state.Cases) != 3 || state.NewCasesTo != "range" {
		t.Fatalf("the window holds two hotspots and three open cases: %+v", state)
	}
	// Every work list on the map holds exactly the cases the Cases table lists for it.
	for _, bucket := range workBuckets[1:] {
		ids := listed("a1", url.Values{"bucket": {bucket}, "sort": {"due"}})
		if len(ids) != state.Buckets[bucket] {
			t.Fatalf("%s: panel counts %d, list has %v", bucket, state.Buckets[bucket], ids)
		}
	}
	if all := listed("a1", url.Values{"group": {"open"}, "sort": {"due"}}); len(all) != state.Open {
		t.Fatalf("Cases lists %v, the panel counts %d open", all, state.Open)
	}
	open := 0
	for _, unit := range state.Units {
		open += unit.Open
	}
	if open > state.Open || len(state.Units) == 0 {
		t.Fatalf("units split the open cases: %+v", state.Units)
	}
	if circle := work("a1", url.Values{"unitPath": {state.Units[0].Path}}); circle.Unit == nil || len(circle.Unit.Bounds) != 4 {
		t.Fatalf("a unit carries its extent for the map: %+v", circle.Unit)
	}

	// New cases go to the range by default, so a division officer lists a new case only once it is late.
	var fresh string
	if err := tx.QueryRow(ctx, `SELECT a.id::text FROM alerts a JOIN detections d ON (d.observed_at, d.id) = (a.observed_at, a.detection_id)
        WHERE a.workspace_id = $1 AND d.source = $2 AND a.observed_at = $3`, prefix+"01", source, observations[1].ObservedAt).Scan(&fresh); err != nil {
		t.Fatal(err)
	}
	bucketOf := func(p panel, id string) string {
		for _, item := range p.Cases {
			if item.ID == id && item.Bucket != nil {
				return *item.Bucket
			}
		}
		return ""
	}
	var beat string
	if err := tx.QueryRow(ctx, "SELECT id::text FROM units WHERE hierarchy_id = $1 AND path = 'ds.c1.d1.r1.b01'",
		prefix+"10").Scan(&beat); err != nil {
		t.Fatal(err)
	}
	if got := bucketOf(work("a1", nil), fresh); got != "needs_unit" {
		t.Fatalf("a case outside every rule needs a unit, got %q", got)
	}
	call("POST", "/alerts/"+fresh+"/assignment", "a1", alertAssignmentRequest{beat, "Hill beat."}, 200)
	before := bucketOf(work("a2", nil), fresh)
	call("PUT", "/settings/cases", "a2", map[string]any{"newCasesTo": "division"}, 403)
	call("PUT", "/settings/cases", "a1", map[string]any{"newCasesTo": "state", "outsidePictures": true}, 400)
	call("PUT", "/settings/cases", "a1", map[string]any{"newCasesTo": "division", "outsidePictures": false}, 200)
	after := work("a2", nil)
	if before != "" || bucketOf(after, fresh) == "" || after.NewCasesTo != "division" {
		t.Fatalf("a new case reaches the division's lists: before %q, after %q", before, bucketOf(after, fresh))
	}

	// The lead is a person of the unit, stored with who chose them; only listed people can be chosen.
	var choices []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(call("GET", "/alerts/"+fresh+"/lead", "a2", nil, 200), &choices); err != nil {
		t.Fatal(err)
	}
	if len(choices) == 0 || choices[0].Kind != "unit" {
		t.Fatalf("the unit's people can lead the case: %+v", choices)
	}
	guard, name := choices[0].ID, choices[0].Name
	call("POST", "/alerts/"+fresh+"/lead", "a2", map[string]string{"userId": "00000000-0000-4000-8000-000000000000"}, 422)
	call("POST", "/alerts/"+fresh+"/lead", "a2", map[string]string{"userId": guard, "note": "Take the ridge path."}, 200)
	var row struct {
		Lead struct{ Name, Note, By string } `json:"lead"`
	}
	if err := json.Unmarshal(call("GET", "/alerts/"+fresh, "a2", nil, 200), &row); err != nil {
		t.Fatal(err)
	}
	if row.Lead.Name != name || row.Lead.Note != "Take the ridge path." || row.Lead.By != "Demo Division Officer" {
		t.Fatalf("lead not stored with who chose it: %+v", row.Lead)
	}
	var context struct {
		Passes []struct{ Hotspots int } `json:"passes"`
	}
	if err := json.Unmarshal(call("GET", "/alerts/"+fresh+"/context", "a2", nil, 200), &context); err != nil {
		t.Fatal(err)
	}
	if len(context.Passes) != 1 || context.Passes[0].Hotspots != 1 {
		t.Fatalf("one satellite pass with one hotspot: %+v", context.Passes)
	}
	var audits int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action IN ('alert.lead', 'workspace.case_settings')`,
		prefix+"01").Scan(&audits); err != nil || audits != 2 {
		t.Fatalf("expected two audit rows, got %d: %v", audits, err)
	}

	// Three VIIRS hotspots of one incident in one pass make a large fire. Two do not.
	large := func() int {
		return len(listed("a1", url.Values{"group": {"open"}, "large": {"true"}}))
	}
	for i := 1; i <= 2; i++ {
		if got := large(); got != 0 {
			t.Fatalf("%d hotspots in a pass: %d cases are large, want none", i, got)
		}
		near := observations[1]
		near.Longitude += float64(i) * 0.003
		ingest(near)
	}
	if got := large(); got != 3 {
		t.Fatalf("three hotspots in a pass: %d cases are large, want 3", got)
	}
}
