package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/nodd"
)

func TestIngestAcrossMonthlyPartitions(t *testing.T) {
	ctx, pool := notificationTestDB(t)
	ctx = context.WithValue(ctx, publicIngestKey{}, true)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())

	midnight := time.Date(2022, 2, 1, 0, 0, 0, 0, time.UTC)
	point := firms.Observation{Latitude: 40, Longitude: -115, Satellite: "N21", Instrument: "VIIRS"}
	store := func(source, product string, point firms.Observation, inserted, linked int) {
		t.Helper()
		counts, err := runIngest(ctx, tx, ingestRun{Source: source, Product: product},
			func(context.Context) ([]firms.Observation, error) { return []firms.Observation{point}, nil })
		if err != nil || counts.Inserted != inserted || counts.Linked != linked {
			t.Fatalf("store %s at %s: got %+v, %v, want %d inserts and %d links", product, point.ObservedAt, counts, err, inserted, linked)
		}
	}
	const nrt, standard, efire = "VIIRS_NOAA21_NRT", "VIIRS_NOAA21_SP", "VIIRS_NOAA21_EFIRE"
	point.ObservedAt = midnight.Add(-3 * time.Minute)
	store(firms.Source, standard, point, 1, 0)
	point.ObservedAt = midnight.Add(-time.Minute)
	store(nodd.Source, efire, point, 1, 1)
	// The near NOAA record is in the previous partition. Its primary is four minutes away.
	point.ObservedAt = midnight.Add(time.Minute)
	store(firms.Source, nrt, point, 1, 1)
	var primary time.Time
	err = tx.QueryRow(ctx, `
		SELECT l.primary_observed_at FROM detection_links l JOIN detections d
		ON (d.id, d.observed_at) = (l.detection_id, l.observed_at)
		WHERE d.source = 'firms' AND d.source_key = $1 AND d.observed_at = $2`,
		point.SourceKey(firms.Source, nrt), point.ObservedAt).Scan(&primary)
	if err != nil || !primary.Equal(midnight.Add(-3*time.Minute)) {
		t.Fatalf("link primary: got %s, %v, want the previous month's standard record", primary, err)
	}
	point.ObservedAt = point.ObservedAt.Add(30 * time.Second)
	store(firms.Source, nrt, point, 0, 0)
	// This record has the same readings and place, and its time is nearer. It takes the place of the NRT record.
	point.ObservedAt = midnight.Add(-2 * time.Minute)
	store(firms.Source, nrt, point, 1, 1)
	var freed bool
	err = tx.QueryRow(ctx, `
		SELECT NOT EXISTS (SELECT FROM detection_links l WHERE (l.detection_id, l.observed_at) = (d.id, d.observed_at))
		FROM detections d WHERE d.source = 'firms' AND d.product = $1 AND d.observed_at = $2`,
		nrt, midnight.Add(time.Minute)).Scan(&freed)
	if err != nil || !freed {
		t.Fatalf("the record that lost its place still has a link: %v", err)
	}

	point.NativeID = "synthetic-id-without-a-time"
	point.ObservedAt = midnight.Add(-24 * time.Hour)
	store("synthetic", "native", point, 1, 0)
	point.ObservedAt = midnight.Add(24 * time.Hour)
	store("synthetic", "native", point, 0, 0)
}

func TestInstallationIngestIntegration(t *testing.T) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		t.Skip("Run make api-test-integration with a migrated database.")
	}
	ctx, pool := notificationTestDB(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())

	if _, err := tx.Exec(ctx, `UPDATE workspaces SET settings = settings || '{"matchingEnabled":false}'`); err != nil {
		t.Fatal(err)
	}
	_, slug, prefix := loadSeedCopy(t, ctx, tx)
	first := prefix + "01"
	_, _, prefix = loadSeedCopy(t, ctx, tx)
	second := prefix + "01"
	if _, err := tx.Exec(ctx, `UPDATE workspaces SET boundary = ST_Translate(boundary, 0.01, 0)
		WHERE id = $1`, second); err != nil {
		t.Fatal(err)
	}

	at := time.Now().UTC().Truncate(time.Minute).Add(-11 * time.Minute)
	point := "16.418669,86.297480"
	outside := "25.321,78.654"
	row := func(coords string, when time.Time) string {
		return fmt.Sprintf("%s,300,0.4,0.4,%s,%s,N21,n,3,D\n", coords, when.Format(time.DateOnly), when.Format("1504"))
	}
	header := "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,confidence,frp,daynight\n"
	payload := row(point, at) + row(outside, at)
	requests := 0
	poller := firmsPollWorker{keys: newFIRMSKeys(tx, nil, testMapKey, roundTripper(func(req *http.Request) (*http.Response, error) {
		requests++
		if req.Method != http.MethodGet {
			return nil, fmt.Errorf("unexpected poll method %s", req.Method)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(header + payload))}, nil
	}))}
	poller.keys.pollSettings.products = []string{"VIIRS_NOAA21_NRT"}
	t.Setenv("FIMRA_INGEST_BOUNDS", "")
	poll := func(wantRequests int) {
		t.Helper()
		if err := poller.poll(ctx, tx, time.Now()); err != nil || requests != wantRequests {
			t.Fatalf("poll got %d requests, expected %d (%v)", requests, wantRequests, err)
		}
	}
	verify := func(when time.Time, wantDetections, wantAlerts int) {
		t.Helper()
		var detections, alerts int
		err := tx.QueryRow(ctx, `
			WITH points AS (
				SELECT d.id FROM detections d JOIN ingest_runs r ON d.ingest_run_id = r.id
				WHERE d.source = 'firms' AND d.product = 'VIIRS_NOAA21_NRT'
				  AND d.observed_at = $1 AND d.workspace_id IS NULL AND r.installation_poll
			)
			SELECT (SELECT count(*) FROM points),
			       (SELECT count(*) FROM alerts WHERE detection_id IN (SELECT id FROM points)
			          AND workspace_id IN ($2, $3))
		`, when, first, second).Scan(&detections, &alerts)
		if err != nil || detections != wantDetections || alerts != wantAlerts {
			t.Fatalf("shared detections=%d and agency alerts=%d, want %d and %d (%v)", detections, alerts, wantDetections, wantAlerts, err)
		}
	}
	poll(1)
	verify(at, 1, 2)
	var runID int64
	if err := tx.QueryRow(ctx, "SELECT max(id) FROM ingest_runs WHERE installation_poll").Scan(&runID); err != nil {
		t.Fatal(err)
	}
	if count, err := matchIngestRun(ctx, tx, runID); err != nil || count != 0 {
		t.Fatalf("matching replay wrote %d matches (%v)", count, err)
	}
	poll(2)
	verify(at, 1, 2)

	// Widen the installation without widening workspace permissions.
	t.Setenv("FIMRA_INGEST_BOUNDS", "66,5,100,39")
	poll(3)
	verify(at, 2, 2)
	var outsideID int64
	err = tx.QueryRow(ctx, `
		SELECT d.id FROM detections d JOIN ingest_runs r ON r.id = d.ingest_run_id
		WHERE r.installation_poll AND d.observed_at = $1 AND ST_X(d.geom) = 78.654
		  AND NOT EXISTS (SELECT FROM alerts WHERE detection_id = d.id)
	`, at).Scan(&outsideID)
	if err != nil {
		t.Fatalf("expected an installation detection with no alert: %v", err)
	}
	var success, latest *time.Time
	err = tx.QueryRow(ctx, `SELECT last_success_at, latest_observation_at FROM installation_feed_satellites
		WHERE source = 'firms' AND product = 'VIIRS_NOAA21_NRT' AND satellite = 'N21'`).Scan(&success, &latest)
	if err != nil || success == nil || latest == nil || !latest.Equal(at) {
		t.Fatalf("expected installation health for NOAA-21, got %v, %v (%v)", success, latest, err)
	}

	// The existing layer replay can pick up a point predating the workspace.
	_, _, late := loadSeedCopy(t, ctx, tx)
	late += "01"
	var version string
	err = tx.QueryRow(ctx, `
		INSERT INTO layer_rematches (layer_version_id, river_job_id, window_start, window_end)
		SELECT v.id, 0, $2, $2 FROM layers l JOIN layer_versions v ON v.layer_id = l.id
		WHERE l.workspace_id = $1 AND l.role = 'forest' AND v.status = 'published'
		RETURNING layer_version_id::text
	`, late, at).Scan(&version)
	if err != nil {
		t.Fatal(err)
	}
	var done bool
	if err := tx.QueryRow(ctx, rematchSQL, version).Scan(&done); err != nil || !done {
		t.Fatalf("layer replay: done=%t (%v)", done, err)
	}
	var historicalAlerts int
	if err := tx.QueryRow(ctx, "SELECT count(*) FROM alerts WHERE workspace_id = $1", late).Scan(&historicalAlerts); err != nil || historicalAlerts != 1 {
		t.Fatalf("expected one alert from before the workspace existed: %d (%v)", historicalAlerts, err)
	}

	// A workspace with a local match can be removed while the shared point stays.
	var transient string
	err = tx.QueryRow(ctx, `
		INSERT INTO workspaces (slug, name, boundary)
		VALUES ($1, 'Synthetic transient workspace', ST_Multi(ST_MakeEnvelope(78.6, 25.3, 78.7, 25.4, 4326)))
		RETURNING id::text
	`, slug+"-transient").Scan(&transient)
	if err != nil {
		t.Fatal(err)
	}
	next := at.Add(time.Minute)
	payload = row(point, next) + row(outside, next)
	if _, err := tx.Exec(ctx, `UPDATE workspaces SET settings = settings || '{"matchingEnabled":false}' WHERE id = $1`, second); err != nil {
		t.Fatal(err)
	}
	poll(4)
	verify(at, 2, 2)
	verify(next, 2, 1)
	var matched int
	if err := tx.QueryRow(ctx, "SELECT count(*) FROM detection_matches WHERE workspace_id = $1 AND observed_at = $2", transient, next).Scan(&matched); err != nil || matched != 1 {
		t.Fatalf("expected a local match without a forest alert: %d (%v)", matched, err)
	}
	if _, err := tx.Exec(ctx, "DELETE FROM workspaces WHERE id = $1", transient); err != nil {
		t.Fatal(err)
	}
	verify(next, 2, 1)
	var exists bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT FROM detections WHERE id = $1)", outsideID).Scan(&exists); err != nil || !exists {
		t.Fatalf("workspace deletion removed shared evidence: %v", err)
	}
}

func TestInstallationMatchRetry(t *testing.T) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		t.Skip("Run make api-test-integration with a migrated database.")
	}
	ctx, pool := notificationTestDB(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	_, _, prefix := loadSeedCopy(t, ctx, tx)
	workspace := prefix + "01"
	if _, err := tx.Exec(ctx, `UPDATE workspaces SET settings = settings || '{"areaMarginMetres":"synthetic failure"}' WHERE id = $1`, workspace); err != nil {
		t.Fatal(err)
	}
	source := "installation_retry"
	observation := firms.Observation{Longitude: 86.297480, Latitude: 16.418669, ObservedAt: time.Now().UTC()}
	counts, err := runIngest(ctx, tx, ingestRun{Source: source, Product: "synthetic"}, func(context.Context) ([]firms.Observation, error) {
		return []firms.Observation{observation}, nil
	})
	if err == nil || counts.Inserted != 1 || counts.Matched != 0 {
		t.Fatalf("expected stored detection with pending match: %+v, %v", counts, err)
	}
	var runID int64
	err = tx.QueryRow(ctx, `SELECT r.id FROM ingest_runs r JOIN detection_match_runs m ON m.ingest_run_id = r.id
		WHERE r.source = $1 AND r.status = 'succeeded'`, source).Scan(&runID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `UPDATE workspaces SET settings = settings - 'areaMarginMetres' WHERE id = $1`, workspace); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "UPDATE detection_match_runs SET retry_after = clock_timestamp() WHERE ingest_run_id = $1", runID); err != nil {
		t.Fatal(err)
	}
	worker := ingestMatchWorker{db: tx}
	for range 2 {
		if err := worker.Work(ctx, nil); err != nil {
			t.Fatal(err)
		}
	}
	var alerts, pending int
	err = tx.QueryRow(ctx, `SELECT
	    (SELECT count(*) FROM alerts a JOIN detections d ON (d.id, d.observed_at) = (a.detection_id, a.observed_at)
	     WHERE a.workspace_id = $1 AND d.ingest_run_id = $2),
	    (SELECT count(*) FROM detection_match_runs WHERE ingest_run_id = $2)`, workspace, runID).Scan(&alerts, &pending)
	if err != nil || alerts != 1 || pending != 0 {
		t.Fatalf("expected one routed alert and no pending work, got %d, %d (%v)", alerts, pending, err)
	}
}
