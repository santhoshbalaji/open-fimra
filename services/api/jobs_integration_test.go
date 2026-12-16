package main

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestAbandonedPollRunsIntegration(t *testing.T) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		t.Skip("Run make api-test-integration with the development stack running and migrated.")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	pool, err := openPool(ctx, loadConfig().databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())

	var stale, recent, backfill int64
	insert := func(kind string, age time.Duration, id *int64) {
		t.Helper()
		if err := tx.QueryRow(ctx, `
			INSERT INTO ingest_runs (kind, source, product, window_start, window_end, started_at)
			VALUES ($1, 'firms', 'VIIRS_NOAA20_NRT', now() - interval '1 day', now(),
			        clock_timestamp() - make_interval(secs => $2))
			RETURNING id`, kind, age.Seconds()).Scan(id); err != nil {
			t.Fatal(err)
		}
	}
	insert("poll", abandonedPollRunAfter+time.Minute, &stale)
	insert("poll", abandonedPollRunAfter-time.Minute, &recent)
	// Backfills close their own interrupted runs and can run for hours.
	insert("backfill", 2*abandonedPollRunAfter, &backfill)

	if _, err := closeAbandonedPollRuns(ctx, tx, abandonedPollRunAfter); err != nil {
		t.Fatal(err)
	}
	status := func(id int64) (string, *string, bool) {
		t.Helper()
		var s string
		var message *string
		var finished bool
		if err := tx.QueryRow(ctx, `SELECT status, error_message, finished_at IS NOT NULL FROM ingest_runs WHERE id = $1`,
			id).Scan(&s, &message, &finished); err != nil {
			t.Fatal(err)
		}
		return s, message, finished
	}
	if s, message, finished := status(stale); s != "failed" || message == nil || !finished {
		t.Errorf("stale poll run: status %s, message %v, finished %v", s, message, finished)
	}
	if s, _, _ := status(recent); s != "running" {
		t.Errorf("recent poll run was closed: %s", s)
	}
	if s, _, _ := status(backfill); s != "running" {
		t.Errorf("backfill run was closed: %s", s)
	}
}
