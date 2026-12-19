package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivertype"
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
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	t.Run("UTC schedule restarts", func(t *testing.T) { testUTCPeriodicClientStarts(t, pool, logger) })
	t.Run("LSA SAF fallback manifest", func(t *testing.T) { testLSASAFFallbackManifest(t, pool) })
}

type periodicTestClock struct{ at time.Time }

func (c periodicTestClock) Now() time.Time       { return c.at }
func (c periodicTestClock) NowOrNil() *time.Time { return &c.at }

func testUTCPeriodicClientStarts(t *testing.T, pool *pgxpool.Pool, logger *slog.Logger) {
	t.Helper()
	t.Setenv("FIMRA_NOAA_NODD_POLL_INTERVAL", "5m")
	t.Setenv("FIMRA_NOAA_NODD_POLL_WINDOWS", "08:00-10:00")
	t.Setenv("FIMRA_NOAA_NODD_POLL_IDLE_INTERVAL", "20m")
	t.Setenv("FIMRA_CDSE_POLL_INTERVAL", "5m")
	t.Setenv("FIMRA_CDSE_POLL_WINDOWS", "08:00-10:00")
	t.Setenv("FIMRA_CDSE_POLL_IDLE_INTERVAL", "20m")
	t.Setenv("FIMRA_LSASAF_POLL_MINUTES", "34,44,54")

	day := time.Now().UTC().Add(72 * time.Hour).Truncate(utcDay)
	for _, tc := range []struct {
		name, kind  string
		first, next time.Duration
		period      time.Duration
	}{
		{"NOAA window", (noddPollArgs{}).Kind(), 8*time.Hour + 5*time.Minute, 8*time.Hour + 10*time.Minute, 5 * time.Minute},
		{"CDSE idle", (cdsePollArgs{}).Kind(), 10 * time.Hour, 10*time.Hour + 20*time.Minute, 5 * time.Minute},
		{"LSA SAF minutes", (lsasafPollArgs{}).Kind(), 8*time.Hour + 34*time.Minute, 8*time.Hour + 44*time.Minute, time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			// Start a fresh leader just before each selected slot. The clock is
			// still before the slot when River constructs the insert, exercising
			// its early-insert margin and the explicit ScheduledAt used for uniqueness.
			start := func(slot time.Time) *rivertype.JobInsertResult {
				t.Helper()
				cfg, jobs, err := profileJobConfig(pool, logger, nil, nil, pushSettings{}, publicProfile)
				if err != nil {
					t.Fatal(err)
				}
				for _, job := range jobs {
					args, opts := job.constructor()
					if args.Kind() == tc.kind {
						if job.runOnStart || opts.UniqueOpts.ByPeriod != tc.period {
							t.Fatalf("startup poll = %v, unique period = %s, want false and %s", job.runOnStart, opts.UniqueOpts.ByPeriod, tc.period)
						}
						cfg.PeriodicJobs = append(cfg.PeriodicJobs, job.riverJob())
					}
				}
				if len(cfg.PeriodicJobs) != 1 {
					t.Fatalf("expected one registered %s schedule, got %d", tc.kind, len(cfg.PeriodicJobs))
				}
				inserted := make(chan *rivertype.JobInsertResult, 1)
				cfg.Test.Time = periodicTestClock{slot.Add(-50 * time.Millisecond)}
				cfg.TestOnly = true
				// The feed jobs stay in the future and this client consumes only
				// the heartbeat queue. No real provider requests can run.
				cfg.Queues = map[string]river.QueueConfig{"heartbeat": {MaxWorkers: 1}}
				cfg.Middleware = []rivertype.Middleware{river.JobInsertMiddlewareFunc(
					func(ctx context.Context, _ []*rivertype.JobInsertParams, insert func(context.Context) ([]*rivertype.JobInsertResult, error)) ([]*rivertype.JobInsertResult, error) {
						results, err := insert(ctx)
						if err == nil && len(results) == 1 {
							inserted <- results[0]
						}
						return results, err
					},
				)}
				client, err := river.NewClient(riverpgxv5.New(pool), cfg)
				if err != nil {
					t.Fatal(err)
				}
				if err := client.Start(ctx); err != nil {
					t.Fatal(err)
				}
				defer func() {
					stopCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
					defer stop()
					if err := client.Stop(stopCtx); err != nil {
						t.Error(err)
					}
				}()
				select {
				case result := <-inserted:
					if !result.Job.ScheduledAt.Equal(slot) {
						t.Errorf("scheduled at %s, want %s", result.Job.ScheduledAt, slot)
					}
					// The insert middleware fires before commit, so wait for
					// the row to become visible before stopping this client.
					tick := time.NewTicker(10 * time.Millisecond)
					defer tick.Stop()
					for {
						var visible bool
						if err := pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM river_job WHERE id = $1)", result.Job.ID).Scan(&visible); err != nil {
							t.Fatal(err)
						}
						if visible {
							return result
						}
						select {
						case <-tick.C:
						case <-ctx.Done():
							t.Fatal(ctx.Err())
						}
					}
				case <-ctx.Done():
					t.Fatal("periodic insert did not run:", ctx.Err())
					return nil
				}
			}

			slot := day.Add(tc.first)
			first := start(slot)
			if first.UniqueSkippedAsDuplicate {
				t.Fatal("first client skipped the slot")
			}
			if _, err := pool.Exec(ctx, "UPDATE river_job SET state = 'completed', finalized_at = now() WHERE id = $1", first.Job.ID); err != nil {
				t.Fatal(err)
			}
			restarted := start(slot)
			if !restarted.UniqueSkippedAsDuplicate || restarted.Job.ID != first.Job.ID {
				t.Fatal("restarted client did not reuse the completed slot")
			}
			next := start(day.Add(tc.next))
			if next.UniqueSkippedAsDuplicate || next.Job.ID == first.Job.ID {
				t.Fatal("the next slot was suppressed")
			}
			// An explicit insertion in the exact slot must collide as
			// well. This detects a key based on the early enqueue time.
			verifyPeriodicSlotKey(t, ctx, pool, logger, tc.kind, slot, first.Job.ID)
		})
	}
}

func verifyPeriodicSlotKey(t *testing.T, ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger, kind string, slot time.Time, id int64) {
	t.Helper()
	cfg, jobs, err := profileJobConfig(pool, logger, nil, nil, pushSettings{}, publicProfile)
	if err != nil {
		t.Fatal(err)
	}
	client, err := river.NewClient(riverpgxv5.New(pool), cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, job := range jobs {
		args, opts := job.constructor()
		if args.Kind() == kind {
			opts.ScheduledAt = slot
			result, err := client.Insert(ctx, args, opts)
			if err != nil {
				t.Fatal(err)
			}
			if !result.UniqueSkippedAsDuplicate || result.Job.ID != id {
				t.Fatal("the inserted job does not claim the exact slot's bucket")
			}
			return
		}
	}
	t.Fatalf("no periodic job for %s", kind)
}

func testLSASAFFallbackManifest(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	t.Setenv("FIMRA_INGEST_BOUNDS", "-4,1,-3,2")
	ctx := t.Context()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	coverage, err := loadIngestCoverage(ctx, tx)
	if err != nil {
		t.Fatal(err)
	}

	const queue = "lsasaf"
	minutes := hourlyPollSchedule{34, 44, 54}
	hour := scheduleTime("2025-01-03T00:00:00Z")
	main := hour.Add(34 * time.Minute)
	fallback := hour.Add(44 * time.Minute)
	check := func(slot time.Time, want bool) {
		t.Helper()
		got, err := skipLSASAFFallback(ctx, tx, queue, minutes, slot)
		if err != nil || got != want {
			t.Errorf("skip at %s = %v, %v, want %v", slot, got, err, want)
		}
	}
	record := func(slot time.Time, state string) {
		t.Helper()
		if _, err := tx.Exec(ctx, `
			INSERT INTO river_job (kind, queue, args, state, scheduled_at, finalized_at)
			VALUES ($1, $2, '{}', $3, $4, $4)
		`, (lsasafPollArgs{}).Kind(), queue, state, slot); err != nil {
			t.Fatal(err)
		}
	}
	validate := func(slot time.Time, key []byte) {
		t.Helper()
		if _, err := tx.Exec(ctx, `
			INSERT INTO lsasaf_feed_scans (slot, first_listed_at, validated_at, coverage_keys)
			VALUES ($1, $1, $1, ARRAY[$2::bytea])
			ON CONFLICT (slot) DO UPDATE SET coverage_keys = EXCLUDED.coverage_keys
		`, slot, key); err != nil {
			t.Fatal(err)
		}
	}

	key := coverageKey(coverage.shape)
	for i := 0; i < 3; i++ {
		validate(hour.Add(-time.Duration(i)*15*time.Minute), key)
	}
	lastScan := hour.Add(-45 * time.Minute)
	validate(lastScan, key)
	check(fallback, false) // A complete batch still needs an earlier successful probe.
	record(main, "completed")
	if _, err := tx.Exec(ctx, "DELETE FROM lsasaf_feed_scans WHERE slot = $1", lastScan); err != nil {
		t.Fatal(err)
	}
	check(fallback, false) // A completed probe may have found an incomplete batch.
	validate(lastScan, coverageKey([]byte("other coverage")))
	check(fallback, false)
	validate(lastScan, key)
	check(fallback, true) // Includes the scans across UTC midnight.
	check(main, false)    // The main probe always runs the 24-hour recovery.
	record(fallback, "discarded")
	check(hour.Add(54*time.Minute), false) // A newer failed probe overrides the main probe.
	check(fallback.Add(time.Hour), false)  // A success from the previous hour does not count.
}
