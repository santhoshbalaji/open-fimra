package main

import (
	"context"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"io"
	"log/slog"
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

func TestPeriodicJobsIntegration(t *testing.T) {
	if os.Getenv("FIMRA_PUBLIC_INTEGRATION") != "1" {
		t.Skip("Run make public-profile-test-integration with the database stack running.")
	}
	configurePollingTest(t)
	settings, err := readFIRMSPollSettings()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, loadConfig().databaseURL)
	if err != nil {
		t.Fatal("could not configure the test database connection")
	}
	defer pool.Close()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())

	keys := newFIRMSKeys(pool, nil, "", nil)
	keys.pollSettings = settings
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg, periodic, err := profileJobConfig(pool, logger, keys, nil, pushSettings{}, agencyProfile)
	if err != nil {
		t.Fatal(err)
	}
	client, err := river.NewClient(riverpgxv5.New(pool), cfg)
	if err != nil {
		t.Fatal(err)
	}

	// Replay two RunOnStart batches using the runtime constructors and River's
	// PostgreSQL insertion path. Roll back the test jobs without running workers.
	base := time.Now().UTC().Add(24 * time.Hour)
	batch := make([]river.InsertManyParams, 0, len(periodic))
	for _, job := range periodic {
		args, opts := job.constructor()
		opts.ScheduledAt = base.Truncate(opts.UniqueOpts.ByPeriod).Add(time.Second)
		batch = append(batch, river.InsertManyParams{Args: args, InsertOpts: opts})
	}
	first, err := client.InsertManyTx(ctx, tx, batch)
	if err != nil {
		t.Fatal(err)
	}
	for i, result := range first {
		if result.UniqueSkippedAsDuplicate {
			t.Fatalf("%s: first start was suppressed", result.Job.Kind)
		}
		state := []string{"completed", "discarded", "cancelled"}[i%3]
		if _, err := tx.Exec(ctx, "UPDATE river_job SET state = $1, finalized_at = now() WHERE id = $2", state, result.Job.ID); err != nil {
			t.Fatal(err)
		}
		batch[i].InsertOpts.ScheduledAt = batch[i].InsertOpts.ScheduledAt.Add(time.Second)
	}
	restarted, err := client.InsertManyTx(ctx, tx, batch)
	if err != nil {
		t.Fatal(err)
	}
	for i, result := range restarted {
		if !result.UniqueSkippedAsDuplicate || result.Job.ID != first[i].Job.ID {
			t.Errorf("%s: restart in the same bucket did not reuse job %d", result.Job.Kind, first[i].Job.ID)
		}
		opts := batch[i].InsertOpts
		opts.ScheduledAt = opts.ScheduledAt.Truncate(opts.UniqueOpts.ByPeriod).Add(opts.UniqueOpts.ByPeriod)
	}
	next, err := client.InsertManyTx(ctx, tx, batch)
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range next {
		if result.UniqueSkippedAsDuplicate {
			t.Errorf("%s: first start in the new bucket was suppressed", result.Job.Kind)
		}
	}
}
