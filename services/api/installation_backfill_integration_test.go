package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivertype"
)

// Run against the migrated public-profile test database and an HTTP fake.
// Drive individual work attempts directly to test interruption and backoff
// without waiting for River's production retry schedule.
func testInstallationBackfill(t *testing.T, cfg config, pool *pgxpool.Pool) {
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	const product = "VIIRS_NOAA20_SP"
	const nrt = "VIIRS_NOAA20_NRT"
	const bounds = "66,5,100,39"
	const areaPrefix = "/api/area/csv/" + testMapKey + "/"
	const availPrefix = "/api/data_availability/csv/" + testMapKey + "/"

	interrupted, stop := context.WithCancel(ctx)
	defer stop()
	spEnd := "2024-02-12"
	seen := map[string]int{}
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if p, ok := strings.CutPrefix(r.URL.Path, availPrefix); ok {
			switch p {
			case product:
				fmt.Fprintf(w, "data_id,min_date,max_date\n%s,2024-02-01,%s\n", p, spEnd)
			case nrt:
				fmt.Fprintf(w, "data_id,min_date,max_date\n%s,2024-02-13,2024-02-14\n", p)
			default:
				http.Error(w, "unexpected product", 400)
			}
			return
		}
		path, ok := strings.CutPrefix(r.URL.Path, areaPrefix)
		parts := strings.Split(path, "/")
		if !ok || len(parts) != 4 || parts[1] != bounds {
			http.Error(w, "unexpected request", 400)
			return
		}
		p, count, date := parts[0], parts[2], parts[3]
		key := p + "/" + date + "/" + count
		seen[key]++
		switch key {
		case product + "/2024-02-06/5":
			if seen[key] == 1 {
				stop()
				return
			}
		case product + "/2024-02-11/2":
			switch seen[key] {
			case 1:
				http.Error(w, "transient failure", 503)
				return
			case 2:
				w.Header().Set("Retry-After", "900")
				http.Error(w, "rate limited", 429)
				return
			}
		case product + "/2024-02-01/5", nrt + "/2024-02-13/2", product + "/2024-02-13/2":
		default:
			http.Error(w, "unexpected chunk", 400)
			return
		}
		fmt.Fprintln(w, "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,confidence,frp,daynight")
		if date == "2024-02-01" {
			for i := range 2001 {
				fmt.Fprintf(w, "20,%.5f,300,0.4,0.4,%s,1230,N20,n,3,D\n", 80+float64(i)/100000, date)
			}
		} else {
			// Two NRT rows at the same location on distinct dates. The SP
			// response keeps a slightly different centroid on one date.
			fmt.Fprintf(w, "20,%s,300,0.4,0.4,%s,1230,N20,n,3,D\n", "80", date)
			if date == "2024-02-13" {
				lon := "80"
				if p == product {
					lon = "80.0004"
					fmt.Fprintln(w, "20,80.05,300,0.4,0.4,2024-02-14,1230,N20,n,3,D")
				}
				fmt.Fprintf(w, "20,%s,300,0.4,0.4,2024-02-14,1230,N20,n,3,D\n", lon)
			}
		}
	}))
	defer server.Close()
	fake := &fakeFIRMS{server: server}
	keys := newFIRMSKeys(pool, nil, testMapKey, fake.transport())
	keys.environmentOnly = true
	keys.pollSettings.products = []string{} // The public poll test covers live ingestion.
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cli := []string{"backfill", "--from", "2024-02-01", "--to", "2024-02-14", "--products", product}
	queue := func() *river.Job[installationBackfillArgs] {
		t.Helper()
		if err := runCommand(ctx, cfg, cli); err != nil {
			t.Fatal(err)
		}
		var id int64
		var args installationBackfillArgs
		if err := pool.QueryRow(ctx, "SELECT id, args FROM river_job WHERE kind = $1 ORDER BY id DESC LIMIT 1",
			installationBackfillQueue).Scan(&id, &args); err != nil {
			t.Fatal(err)
		}
		return &river.Job[installationBackfillArgs]{JobRow: &rivertype.JobRow{ID: id, Attempt: 1}, Args: args}
	}
	job := queue()
	if dup := queue(); dup.ID != job.ID {
		t.Fatalf("admitted two active archive jobs: %d and %d", job.ID, dup.ID)
	}
	var waited time.Duration
	worker := installationBackfillWorker{db: pool, keys: keys, logger: logger, budget: 1500,
		wait: func(ctx context.Context, delay time.Duration) error {
			waited += delay
			return ctx.Err()
		}}
	// The River middleware applies the same context marker in public runtime.
	publicCtx := context.WithValue(ctx, publicIngestKey{}, true)
	if err := worker.Work(context.WithValue(interrupted, publicIngestKey{}, true), job); !errors.Is(err, context.Canceled) {
		t.Fatalf("interrupted worker returned %v", err)
	}
	if waited != 24*time.Second { // two availability calls and two five-day chunks
		t.Fatalf("unexpected pacing before interruption: %v", waited)
	}
	// Simulate an ingest run left open by an abrupt termination.
	if _, err := pool.Exec(ctx, `
		INSERT INTO ingest_runs (kind, source, product, window_start, window_end, coverage_key)
		SELECT kind, source, product, window_start, window_end, coverage_key FROM ingest_runs
		WHERE kind = 'backfill' AND status = 'failed' LIMIT 1`); err != nil {
		t.Fatal(err)
	}
	if err := worker.Work(publicCtx, job); err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("expected recorded HTTP 503: %v", err)
	}
	if retry := worker.NextRetry(job); time.Until(retry) < 59*time.Second {
		t.Fatalf("missing retry backoff: %v", retry)
	}
	err := worker.Work(publicCtx, job)
	var snooze *river.JobSnoozeError
	if !errors.As(err, &snooze) || snooze.Duration != 15*time.Minute {
		t.Fatalf("expected Retry-After cooldown, got %v", err)
	}
	if err := worker.Work(publicCtx, job); err != nil {
		t.Fatal(err)
	}
	if err := worker.Work(publicCtx, job); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if seen[product+"/2024-02-01/5"] != 1 || seen[nrt+"/2024-02-13/2"] != 1 || seen[product+"/2024-02-11/2"] != 3 {
		t.Errorf("resume and replay made unexpected requests: %v", seen)
	}
	spEnd = "2024-02-14"
	mu.Unlock()

	// Run the same job under the actual public River client as SP catches up.
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (slug, name, boundary)
		VALUES ('archive-test', 'Synthetic workspace', ST_Multi(ST_MakeEnvelope(79, 19, 81, 21, 4326)))`); err != nil {
		t.Fatal(err)
	}
	runtimeJobs, err := newProfileJobClient(pool, logger, keys, nil, pushSettings{}, publicProfile)
	if err != nil {
		t.Fatal(err)
	}
	events, unsubscribe := runtimeJobs.Subscribe(river.EventKindJobCompleted, river.EventKindJobFailed, river.EventKindJobSnoozed)
	defer unsubscribe()
	if err := runtimeJobs.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := runtimeJobs.Stop(stopCtx); err != nil {
			t.Error(err)
		}
	}()
	awaitCompletion := func(id int64) {
		t.Helper()
		for {
			select {
			case <-ctx.Done():
				t.Fatalf("public River backfill %d did not complete", id)
			case event, ok := <-events:
				if !ok {
					t.Fatal("public River event stream closed")
				}
				if event.Job.ID != id {
					continue
				}
				if event.Kind != river.EventKindJobCompleted {
					t.Fatalf("public job state: %s (%v)", event.Job.State, event.Job.Errors)
				}
				return
			}
		}
	}
	awaitCompletion(job.ID)
	var detections, links, failed, running, pending, matches, done int
	err = pool.QueryRow(ctx, `
		SELECT (SELECT count(*) FROM detections WHERE observed_at < '2024-02-15'),
		       (SELECT count(*) FROM detection_links WHERE observed_at < '2024-02-15'),
		       (SELECT count(*) FROM ingest_runs WHERE kind = 'backfill' AND status = 'failed'),
		       (SELECT count(*) FROM ingest_runs WHERE kind = 'backfill' AND status = 'running'),
		       (SELECT count(*) FROM detection_match_runs),
		       (SELECT count(*) FROM detection_matches),
		       (SELECT (progress->>'completed_product_days')::int FROM installation_backfill_progress WHERE job_id = $1)
	`, job.ID).Scan(&detections, &links, &failed, &running, &pending, &matches, &done)
	if err != nil || detections != 2008 || links != 2 || failed != 4 || running != 0 || pending != 0 || matches != 0 || done != 14 {
		t.Fatalf("detections=%d links=%d failed=%d running=%d pending=%d matches=%d days=%d (%v)",
			detections, links, failed, running, pending, matches, done, err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM workspaces WHERE slug = 'archive-test'"); err != nil {
		t.Fatal(err)
	}
	if err := runCommand(ctx, cfg, []string{"backfill", "status", fmt.Sprint(job.ID)}); err != nil {
		t.Fatal(err)
	}
	control, err := river.NewClient(riverpgxv5.New(pool), &river.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := runCommand(ctx, cfg, []string{"backfill", "pause"}); err != nil {
		t.Fatal(err)
	}
	replay := queue()
	if replay.ID == job.ID {
		t.Fatal("could not queue a new pass after completion")
	}
	if err := worker.Work(publicCtx, replay); !errors.As(err, &snooze) {
		t.Fatalf("paused queue did not defer work: %v", err)
	}
	if err := runCommand(ctx, cfg, []string{"backfill", "resume"}); err != nil {
		t.Fatal(err)
	}
	if q, err := control.QueueGet(ctx, installationBackfillQueue); err != nil || q.PausedAt != nil {
		t.Fatalf("resumed queue = %v (%v)", q, err)
	}
	awaitCompletion(replay.ID)
	mu.Lock()
	defer mu.Unlock()
	if seen[product+"/2024-02-13/2"] != 1 {
		t.Errorf("replay fetched covered dates again: %v", seen)
	}
}
