package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/nodd"
)

func TestPublicFeedIntegration(t *testing.T) {
	ctx, pool := notificationTestDB(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	_, slug, prefix := loadSeedCopy(t, ctx, tx)
	workspace := prefix + "01"
	if _, err := tx.Exec(ctx, `UPDATE layer_features
		SET geom=ST_Multi(ST_Union(geom,ST_MakeEnvelope(86.25,16.34,86.27,16.35,4326)))
		WHERE layer_version_id=$1 AND code='F01'`, prefix+"31"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FIMRA_INGEST_BOUNDS", "86.24,16.33,86.33,16.46")
	now := time.Now().UTC().Truncate(time.Minute)
	first := now.Add(-15 * time.Minute)
	type sourceInput struct {
		source, product string
		observation     firms.Observation
	}
	inputs := []sourceInput{
		{firms.Source, "VIIRS_NOAA20_NRT", firms.Observation{Latitude: 16.345, Longitude: 86.255, ObservedAt: first, Satellite: "N20", Instrument: "VIIRS"}},
		{nodd.Source, nodd.Satellites[0].Product, firms.Observation{Latitude: 16.345, Longitude: 86.256, ObservedAt: first.Add(detectionCopyWindow + time.Minute), Satellite: "N20", Instrument: "VIIRS", NativeID: "synthetic-before:1:1", NativeIDHasObservedAt: true}},
		{firms.Source, "VIIRS_NOAA20_NRT", firms.Observation{Latitude: 16.420, Longitude: 86.295, ObservedAt: first, Satellite: "N20", Instrument: "VIIRS"}},
		{nodd.Source, nodd.Satellites[0].Product, firms.Observation{Latitude: 16.420, Longitude: 86.296, ObservedAt: first.Add(detectionCopyWindow + time.Minute), Satellite: "N20", Instrument: "VIIRS", NativeID: "synthetic-after:1:1", NativeIDHasObservedAt: true}},
	}
	insertDirect := func(in sourceInput, want int) {
		t.Helper()
		counts, err := runIngest(ctx, tx, ingestRun{Source: in.source, Product: in.product},
			func(context.Context) ([]firms.Observation, error) { return []firms.Observation{in.observation}, nil })
		if err != nil || counts.Inserted != want {
			t.Fatalf("direct %s: %+v, %v", in.source, counts, err)
		}
	}
	for _, in := range inputs[:2] {
		insertDirect(in, 1)
	}

	const eventA = "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAA"
	const eventB = "IN-2026-BBBBBBBBBBBBBBBBBBBBBBBBBA"
	const eventC = "IN-2026-CCCCCCCCCCCCCCCCCCCCCCCCCA"
	const eventD = "IN-2026-DDDDDDDDDDDDDDDDDDDDDDDDDA"
	const observationFile = "v/map/agency-observations.ndjson.gz"
	const checkpointFile = "v/seed/events/changes/checkpoint.json"
	const eventPointer = "events/changes/latest.json"
	var lock sync.Mutex
	files := map[string][]byte{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		body, ok := files[strings.TrimPrefix(r.URL.Path, "/published/")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(body)
	}))
	defer server.Close()
	store := func(path string, body []byte) {
		lock.Lock()
		defer lock.Unlock()
		files[path] = body
	}
	jsonFile := func(path string, value any) {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		store(path, data)
	}
	linesFile := func(path string, rows ...any) {
		var data bytes.Buffer
		gz := gzip.NewWriter(&data)
		for _, row := range rows {
			if err := json.NewEncoder(gz).Encode(row); err != nil {
				t.Fatal(err)
			}
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		store(path, data.Bytes())
	}
	checkpoint := func(stamp time.Time) {
		jsonFile("latest.json", map[string]any{"map_as_of": stamp, "agency_observations": observationFile})
	}
	pointer := func(cursor, head string) {
		jsonFile(eventPointer, map[string]any{"schema_version": 1, "epoch": "fixture", "floor": "5",
			"cursor": cursor, "head": head, "dossier": "https://fire-map.example.invalid/fires/", "checkpoints": []map[string]string{{"file": checkpointFile}}})
	}
	event := func(id string, revision int, sequence, status string, key string, lon, lat float64) map[string]any {
		return map[string]any{"schema_version": 1, "id": id, "revision": revision,
			"sequence": sequence, "recorded_at": now.Add(time.Duration(revision) * time.Second),
			"detail":      "v/content/events/" + id + "/summary.json",
			"summary":     map[string]any{"first_seen": first, "last_seen": first, "status": map[string]string{"text": status}},
			"association": map[string]any{"location": []float64{lon, lat}, "source_keys": []string{key}}}
	}
	batch := func(version, after, through, previous string, records ...any) string {
		base := "v/" + version + "/events/changes/"
		jsonFile(base+"batch.json", map[string]any{"schema_version": 1, "epoch": "fixture", "after": after, "through": through,
			"records": len(records), "data": "changes.ndjson.gz", "previous": previous})
		linesFile(base+"changes.ndjson.gz", records...)
		return base + "batch.json"
	}
	var observations []any
	for _, in := range inputs {
		observations = append(observations, publishedObservation{
			Schema: 1, Observation: in.observation, Source: in.source, Product: in.product,
			SourceKey: in.observation.SourceKey(in.source, in.product),
		})
	}
	linesFile(observationFile, observations...)
	checkpoint(now)
	key := inputs[0].observation.SourceKey(inputs[0].source, inputs[0].product)
	keyOther := inputs[3].observation.SourceKey(inputs[3].source, inputs[3].product)
	jsonFile(checkpointFile, map[string]any{"schema_version": 1, "epoch": "fixture", "cursor": "5", "agency_events": "agency-events.ndjson.gz"})
	initial := event(eventA, 1, "1", "Seen in the last pass", key, 80, 20)
	initial["association"].(map[string]any)["source_keys"] = []string{key, keyOther}
	linesFile("v/seed/events/changes/agency-events.ndjson.gz",
		initial,
		event(eventB, 1, "2", "Seen in the last pass", keyOther, 86.255, 16.345))
	pointer("5", "")

	base, err := url.Parse(server.URL + "/published/")
	if err != nil {
		t.Fatal(err)
	}
	feed := &publicFeed{base: base, stale: 30 * time.Minute, client: server.Client()}
	poll := func() {
		t.Helper()
		if err := feed.poll(ctx, tx, now); err != nil {
			t.Fatal(err)
		}
		if !feed.preferred(ctx, tx) {
			t.Fatal("healthy feed should suppress direct polls")
		}
	}
	poll()
	for _, in := range inputs[2:] {
		insertDirect(in, 0)
	}
	for _, in := range inputs {
		var native, linked, alertCount int
		sourceKey := in.observation.SourceKey(in.source, in.product)
		err := tx.QueryRow(ctx, `SELECT
			(SELECT count(*) FROM detections WHERE source=$1 AND source_key=$2),
			(SELECT count(*) FROM detections d JOIN detection_links l ON (l.detection_id,l.observed_at)=(d.id,d.observed_at)
			 JOIN detections p ON (p.id,p.observed_at)=(l.primary_id,l.primary_observed_at)
			 WHERE d.source='fire_map' AND d.source_key=$2 AND p.source_key=$2),
			(SELECT count(*) FROM alerts a JOIN detections d ON (d.id,d.observed_at)=(a.detection_id,a.observed_at)
			 WHERE a.workspace_id=$3 AND d.source_key=$2)`, in.source, sourceKey, workspace).Scan(&native, &linked, &alertCount)
		if err != nil || native != 1 || linked != 1 || alertCount != 1 {
			t.Fatalf("%s %s reconciliation: native=%d receipt=%d routed=%d: %v", in.source, sourceKey, native, linked, alertCount, err)
		}
	}
	incident := func(sourceKey string) string {
		t.Helper()
		var id string
		if err := tx.QueryRow(ctx, `SELECT m.incident_id::text FROM incident_members m JOIN alerts a ON a.id=m.alert_id
			JOIN detections d ON (d.id,d.observed_at)=(a.detection_id,a.observed_at)
			WHERE a.workspace_id=$1 AND d.source_key=$2`, workspace, sourceKey).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	firstCase, otherCase := incident(key), incident(keyOther)
	if firstCase == otherCase {
		t.Fatal("fixture requires two incidents")
	}
	request := notificationRequests(t, api{reader: tx, logger: slog.Default()}.handler, prefix, "")
	apiPath := "/api/v1/workspaces/" + slug + "/incidents"
	call := func(subject, method, path, body string, status int, result any) {
		t.Helper()
		w := request(subject, method, apiPath+path, body)
		if w.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
		}
		if result != nil {
			if err := json.Unmarshal(w.Body.Bytes(), result); err != nil {
				t.Fatal(err)
			}
		}
	}
	type eventLink struct {
		ID, Decision, Evidence, Status, URL, UpdatedAt string
		PublicOutcome                                  *publicOutcome
	}
	readLinks := func(caseID string) map[string]eventLink {
		t.Helper()
		var detail struct {
			Events []eventLink `json:"public_events"`
		}
		call("a1", http.MethodGet, "/"+caseID, "", http.StatusOK, &detail)
		result := map[string]eventLink{}
		for _, link := range detail.Events {
			result[link.ID] = link
		}
		return result
	}
	links := readLinks(firstCase)
	if links[eventA].Evidence != "member" || links[eventB].Evidence != "space_time" ||
		links[eventA].Decision != "suggested" || links[eventA].URL != "https://fire-map.example.invalid/fires/?id="+eventA {
		t.Fatalf("expected exact and spatial suggestions: %+v", links)
	}
	review := func(subject, caseID, eventID, decision string, status int) {
		t.Helper()
		call(subject, http.MethodPut, "/"+caseID+"/public-events/"+eventID, `{"decision":`+strconv.Quote(decision)+`}`, status, nil)
	}
	review("a3", firstCase, eventA, "confirmed", http.StatusForbidden)
	review("a1", firstCase, eventA, "confirmed", http.StatusNoContent)
	review("a1", firstCase, eventB, "rejected", http.StatusNoContent)
	review("a1", otherCase, eventA, "confirmed", http.StatusNoContent)
	var listing struct{ Total int }
	call("a1", http.MethodGet, "?publicEvents=linked", "", http.StatusOK, &listing)
	if listing.Total != 2 {
		t.Fatalf("confirmed filter total: %d", listing.Total)
	}
	var audit int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE workspace_id=$1
		AND action IN ('incident.public_event.confirm','incident.public_event.reject')`, workspace).Scan(&audit); err != nil || audit != 3 {
		t.Fatalf("audit decisions: %d: %v", audit, err)
	}

	t.Run("opt-in and signed outcome lifecycle", func(t *testing.T) {
		settings := "/api/v1/workspaces/" + slug + "/settings/outcome-sharing"
		toggle := func(subject, method, body string, code int, enabled bool) {
			t.Helper()
			w := request(subject, method, settings, body)
			if w.Code != code || (code == 200 && !strings.Contains(w.Body.String(), `"enabled":`+strconv.FormatBool(enabled))) {
				t.Fatalf("%s settings: %d %s", method, w.Code, w.Body)
			}
		}
		route := "/" + firstCase + "/public-events/" + eventA + "/outcome"
		body := `{"outcome":"vegetation_fire","verified_on":"2000-06-30","area_class":"under_1_ha"}`
		toggle("a1", http.MethodGet, "", 200, false)
		call("a1", http.MethodPut, route, body, 403, nil)
		toggle("a2", http.MethodPut, `{"enabled":true}`, 403, false)
		toggle("a1", http.MethodPut, `{}`, 400, false)
		toggle("a1", http.MethodPut, `{"enabled":true}`, 200, true)
		toggle("a1", http.MethodPut, `{"enabled":true}`, 200, true)
		call("a3", http.MethodPut, route, body, 403, nil)
		call("a1", http.MethodPut, route, strings.Replace(body, "vegetation_fire", "other", 1), 400, nil)
		call("a1", http.MethodPut, route, strings.TrimSuffix(body, "}")+`,"notes":"synthetic"}`, 400, nil)
		call("a1", http.MethodPut, strings.Replace(route, eventA, eventB, 1), body, 409, nil)
		call("a1", http.MethodPut, route, body, 204, nil)
		call("a1", http.MethodPut, strings.Replace(route, firstCase, otherCase, 1), body, 409, nil)
		if outcome := readLinks(firstCase)[eventA].PublicOutcome; outcome == nil || outcome.AreaClass != "under_1_ha" {
			t.Fatalf("shared outcome did not appear in incident detail: %+v", outcome)
		}
		snapshot := func(retracted bool) outcomeSnapshot {
			t.Helper()
			value, err := readOutcomeSnapshot(ctx, tx, "demo-agency")
			if err != nil || len(value.Reports) != 1 || value.Reports[0].EventID != eventA ||
				value.Reports[0].Retracted != retracted || (value.Reports[0].publicOutcome == nil) != retracted {
				t.Fatalf("export: %+v, %v", value, err)
			}
			return value
		}
		first := snapshot(false)
		call("a1", http.MethodDelete, route, "", 204, nil)
		if next := snapshot(true); next.Sequence != first.Sequence+1 {
			t.Fatalf("retraction sequence: %d after %d", next.Sequence, first.Sequence)
		}
		call("a1", http.MethodPut, route, body, 204, nil)
		toggle("a1", http.MethodPut, `{"enabled":false}`, 200, false)
		snapshot(true)
		toggle("a1", http.MethodPut, `{"enabled":true}`, 200, true)
		snapshot(true)
		toggle("a1", http.MethodPut, `{"enabled":false}`, 200, false)
		var changes int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE workspace_id=$1
			AND action LIKE 'public_outcome_sharing.%' AND actor_kind='user'`, workspace).Scan(&changes); err != nil || changes != 7 {
			t.Fatalf("outcome audit: %d, %v", changes, err)
		}
	})

	revised := batch("revision", "5", "7", "", event(eventA, 2, "7", "No data for the last pass", key, 80, 20))
	pointer("7", revised)
	poll()
	if link := readLinks(firstCase)[eventA]; link.Decision != "confirmed" || link.Status != "No data for the last pass" || link.UpdatedAt == "" {
		t.Fatalf("revision lost link or status: %+v", link)
	}
	// The ledger refreshes a coverage revision in place under a new sequence.
	again := event(eventA, 2, "8", "Not seen in 3 expected passes · cloud unknown", key, 80, 20)
	refreshed := batch("refreshed", "7", "8", revised, again)
	pointer("8", refreshed)
	poll()
	if link := readLinks(firstCase)[eventA]; link.Decision != "confirmed" || link.Status != "Not seen in 3 expected passes · cloud unknown" {
		t.Fatalf("a refreshed revision kept the old status: %+v", link)
	}
	tombstone := func(id, sequence, kind, merge string, successors ...string) map[string]any {
		return map[string]any{"schema_version": 1, "id": id, "revision": 3, "sequence": sequence,
			"recorded_at": now, "tombstone": kind, "merged_into": merge, "successors": successors}
	}
	merged := batch("merge", "8", "9", refreshed, tombstone(eventA, "9", "merged", eventB))
	pointer("9", merged)
	poll()
	if links := readLinks(firstCase); len(links) != 1 || links[eventB].Decision != "rejected" {
		t.Fatalf("newer decision on survivor should persist: %+v", links)
	}
	if links := readLinks(otherCase); len(links) != 1 || links[eventB].Decision != "confirmed" {
		t.Fatalf("merge lost the confirmed link: %+v", links)
	}
	published := batch("successors", "9", "11", merged,
		event(eventC, 1, "10", "Seen in the last pass", keyOther, 80, 20),
		tombstone(eventB, "11", "superseded", "", eventC, eventD))
	pointer("11", published)
	poll()
	if links := readLinks(otherCase); len(links) != 1 || links[eventC].Decision != "confirmed" {
		t.Fatalf("supersession failed: %+v", links)
	}
	late := batch("late", "11", "12", published, event(eventD, 1, "12", "Seen in the last pass", key, 80, 20))
	pointer("13", late)
	poll()
	if links := readLinks(otherCase); len(links) != 2 || links[eventC].Decision != "confirmed" || links[eventD].Decision != "confirmed" {
		t.Fatalf("late successor did not inherit confirmed link: %+v", links)
	}
	if links := readLinks(firstCase); links[eventD].Decision != "rejected" {
		t.Fatalf("rejected link did not survive lineage: %+v", links)
	}
	poll()

	// Recover after the feed floor advances. An event absent from a scoped
	// checkpoint keeps the status and agency decision already imported.
	const scopedCheckpoint = "v/scoped/events/changes/checkpoint.json"
	jsonFile(scopedCheckpoint, map[string]any{"schema_version": 1, "epoch": "fixture", "cursor": "14",
		"agency_events": "agency-events.ndjson.gz", "scope_limited": true})
	linesFile("v/scoped/events/changes/agency-events.ndjson.gz", event(eventC, 2, "14", "No data for the last pass", keyOther, 80, 20))
	jsonFile(eventPointer, map[string]any{"schema_version": 1, "epoch": "fixture", "floor": "14", "cursor": "14",
		"dossier": "https://fire-map.example.invalid/fires/", "checkpoints": []map[string]string{{"file": scopedCheckpoint}}})
	poll()
	if links := readLinks(otherCase); links[eventC].Status != "No data for the last pass" ||
		links[eventD].Status != "Seen in the last pass" || links[eventD].Decision != "confirmed" {
		t.Fatalf("scoped recovery changed an absent event: %+v", links)
	}

	// A new department reads every fire in the country at once. Joining them
	// one by one took minutes.
	const countryCheckpoint = "v/country/events/changes/checkpoint.json"
	jsonFile(countryCheckpoint, map[string]any{"schema_version": 1, "epoch": "country", "cursor": "20000",
		"agency_events": "agency-events.ndjson.gz", "scope_limited": true})
	const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	country := make([]any, 20_000)
	for i := range country {
		id := "IN-2026-E" + strings.Repeat("A", 22) + string([]byte{letters[i>>10&31], letters[i>>5&31], letters[i&31]})
		country[i] = event(id, 1, strconv.Itoa(i+1), "Seen in the last pass", inputs[0].source+":"+inputs[0].product+":country-"+strconv.Itoa(i), 80, 20)
	}
	linesFile("v/country/events/changes/agency-events.ndjson.gz", country...)
	jsonFile(eventPointer, map[string]any{"schema_version": 1, "epoch": "country", "floor": "20000", "cursor": "20000",
		"dossier": "https://fire-map.example.invalid/fires/", "checkpoints": []map[string]string{{"file": countryCheckpoint}}})
	started := time.Now()
	poll()
	if took := time.Since(started); took > 30*time.Second {
		t.Fatalf("the first read of the whole country took %s", took)
	}

	checkpoint(now.Add(-2 * time.Hour))
	if err := feed.poll(ctx, tx, now); err == nil || feed.preferred(ctx, tx) {
		t.Fatalf("stale feed should allow direct polling: %v", err)
	}
	checkpoint(now)
	poll()
	server.Close()
	if err := feed.poll(ctx, tx, now); err == nil || feed.preferred(ctx, tx) {
		t.Fatalf("unreachable feed should allow direct polling: %v", err)
	}
	if got := readLinks(otherCase)[eventD].Decision; got != "confirmed" {
		t.Fatalf("outage lost decision: %s", got)
	}
}
