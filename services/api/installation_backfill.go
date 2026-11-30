package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

const (
	installationBackfillQueue = "installation_backfill"
	installationBackfillSlice = 20 * time.Minute
	// The API can charge more than one transaction per request, depending
	// on the size of the result. Budget five units per product-day and
	// five for availability and honor any upstream 429.
	archiveDayCost = 5
)

type installationBackfillArgs struct {
	Bounds   firms.Bounds `json:"bounds"`
	Products []string     `json:"products"`
	From     string       `json:"from"`
	To       string       `json:"to"`
}

func (installationBackfillArgs) Kind() string { return installationBackfillQueue }

func (installationBackfillArgs) InsertOpts() river.InsertOpts {
	// Keep a single active archive job per installation, including across
	// replicas. In particular a second job cannot bypass a 429 cooldown.
	return river.InsertOpts{Queue: installationBackfillQueue, MaxAttempts: 10, UniqueOpts: river.UniqueOpts{
		ByQueue: true, ByState: []rivertype.JobState{
			rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRunning,
			rivertype.JobStateRetryable, rivertype.JobStateScheduled,
		},
	}}
}

func installationBackfillBudget() (int, error) {
	budget, err := strconv.Atoi(envOr("FIMRA_FIRMS_BACKFILL_BUDGET", "1500"))
	if err != nil || budget < archiveDayCost*firms.MaxDayRange || budget > 4500 {
		return 0, errors.New("FIMRA_FIRMS_BACKFILL_BUDGET must be an integer from 25 to 4500")
	}
	return budget, nil
}

type archiveWindow struct {
	product     string
	first, last time.Time
}

type archiveChunk struct {
	product string
	firms.Chunk
}

type archiveProgress struct {
	RequestedDays int        `json:"requested_product_days"`
	AvailableDays int        `json:"available_product_days"`
	DoneDays      int        `json:"completed_product_days"`
	FailedChunks  int        `json:"failed_chunks_this_attempt"`
	UpdatedAt     time.Time  `json:"updated_at"`
	ETA           *time.Time `json:"estimated_finish,omitempty"`
}

type installationBackfillWorker struct {
	river.WorkerDefaults[installationBackfillArgs]
	db     backfillDB
	keys   *firmsKeys
	logger *slog.Logger
	budget int
	wait   func(context.Context, time.Duration) error
}

func (*installationBackfillWorker) Timeout(*river.Job[installationBackfillArgs]) time.Duration {
	return installationBackfillSlice + firms.TransactionWindow + 2*time.Minute
}

func (*installationBackfillWorker) NextRetry(job *river.Job[installationBackfillArgs]) time.Time {
	return time.Now().Add(time.Minute << min(max(job.Attempt-1, 0), 5))
}

func (w *installationBackfillWorker) pace(ctx context.Context, cost int) error {
	// Wait before each request, even the first one after a restart. This
	// spreads the local budget across the window without an initial burst.
	delay := (firms.TransactionWindow*time.Duration(cost) + time.Duration(w.budget-1)) / time.Duration(w.budget)
	return w.wait(ctx, delay)
}

func waitForArchive(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return ctx.Err()
	}
}

func (w *installationBackfillWorker) Work(ctx context.Context, job *river.Job[installationBackfillArgs]) error {
	err := w.run(ctx, job)
	var limit *firms.RateLimitError
	if errors.As(err, &limit) {
		delay := max(firms.TransactionWindow, limit.RetryAfter)
		w.logger.Warn("FIRMS installation backfill rate limited", "job_id", job.ID, "retry_at", time.Now().Add(delay))
		return river.JobSnooze(delay)
	}
	return err
}

func (w *installationBackfillWorker) run(ctx context.Context, job *river.Job[installationBackfillArgs]) error {
	started := time.Now()
	args := job.Args
	first, firstErr := time.Parse(time.DateOnly, args.From)
	last, lastErr := time.Parse(time.DateOnly, args.To)
	if firstErr != nil || lastErr != nil || first.After(last) {
		return river.JobCancel(errors.New("invalid installation backfill date range"))
	}
	current, err := configuredIngestBounds()
	if err != nil {
		return err
	}
	if current == nil || *current != args.Bounds {
		return river.JobCancel(errors.New("installation ingest bounds changed; queue a backfill for the current bounds"))
	}
	coverage, err := loadIngestCoverage(ctx, w.db)
	if err != nil {
		return err
	}

	// River has at most one active job of this kind. A hard stop can leave
	// its last ingest run open. Data and success status commit together.
	if _, err := w.db.Exec(ctx, `
		UPDATE ingest_runs SET status = 'failed', finished_at = clock_timestamp(),
		    error_message = 'installation backfill interrupted'
		WHERE kind = 'backfill' AND workspace_id IS NULL AND coverage_key IS NOT NULL
		  AND source = 'firms' AND status = 'running'`); err != nil {
		return fmt.Errorf("close interrupted backfill runs: %w", err)
	}

	if err := w.checkArchiveQueue(ctx); err != nil {
		return err
	}
	fetch, available, err := w.keys.backfillClient(ctx)
	if err != nil {
		return err
	}
	availability := func(ctx context.Context, product string) (time.Time, time.Time, error) {
		if err := w.pace(ctx, archiveDayCost); err != nil {
			return time.Time{}, time.Time{}, err
		}
		if err := w.checkArchiveQueue(ctx); err != nil {
			return time.Time{}, time.Time{}, err
		}
		return available(ctx, product)
	}
	windows, err := archiveWindows(ctx, args.Products, first, last, firms.Day(started), availability)
	if err != nil {
		return err
	}
	progress := archiveProgress{RequestedDays: days(first, last) * len(args.Products)}
	var chunks []archiveChunk
	for _, window := range windows {
		done, err := finishedArchiveDays(ctx, w.db, coverage, window)
		if err != nil {
			return err
		}
		progress.AvailableDays += days(window.first, window.last)
		progress.DoneDays += len(done)
		for _, chunk := range firms.PlanChunks(window.first, window.last, firms.MaxDayRange, func(day time.Time) bool { return done[day] }) {
			chunks = append(chunks, archiveChunk{product: window.product, Chunk: chunk})
		}
	}
	if len(chunks) > 0 {
		if err := prioritizeUntriedChunks(ctx, w.db, coverage, first, last, chunks); err != nil {
			return err
		}
	}
	processingStarted, previouslyDone := time.Now(), progress.DoneDays
	report := func() error {
		progress.UpdatedAt = time.Now().UTC()
		left := progress.AvailableDays - progress.DoneDays
		perDay := firms.TransactionWindow * archiveDayCost / time.Duration(w.budget)
		if done := progress.DoneDays - previouslyDone; done > 0 {
			perDay = max(perDay, time.Since(processingStarted)/time.Duration(done))
		}
		eta := progress.UpdatedAt.Add(perDay * time.Duration(left))
		progress.ETA = &eta
		_, err := w.db.Exec(ctx, `
			INSERT INTO installation_backfill_progress (job_id, progress) VALUES ($1, $2)
			ON CONFLICT (job_id) DO UPDATE SET progress = excluded.progress`, job.ID, progress)
		return err
	}
	if err := report(); err != nil {
		return err
	}
	w.logger.Info("Planned FIRMS installation backfill", "job_id", job.ID, "progress", progress)
	var failures []error
	consecutiveFailures := 0
	for _, chunk := range chunks {
		if time.Since(started) >= installationBackfillSlice {
			if len(failures) > 0 {
				return errors.Join(failures...)
			}
			return river.JobSnooze(5 * time.Second)
		}
		if err := w.checkArchiveQueue(ctx); err != nil {
			return err
		}
		if err := w.pace(ctx, archiveDayCost*chunk.Days); err != nil {
			return err
		}
		if err := w.checkArchiveQueue(ctx); err != nil {
			return err
		}
		counts, err := runIngest(ctx, w.db, ingestRun{
			Kind: runBackfill, Source: firms.Source, Product: chunk.product, Coverage: coverage.shape,
			WindowStart: chunk.Start, WindowEnd: chunk.End(),
		}, func(ctx context.Context) ([]firms.Observation, error) {
			observations, err := fetch(ctx, chunk.product, coverage.box, chunk.Start, chunk.Days)
			if err != nil {
				return observations, err
			}
			for _, o := range observations {
				if o.ObservedAt.Before(chunk.Start) || !o.ObservedAt.Before(chunk.End()) {
					return nil, errors.New("FIRMS returned an observation outside the requested dates")
				}
			}
			return observations, nil
		})
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err == nil {
			progress.DoneDays += chunk.Days
			consecutiveFailures = 0
		} else {
			progress.FailedChunks++
			consecutiveFailures++
			failures = append(failures, err)
		}
		reportErr := report()
		w.logger.Info("FIRMS installation backfill chunk", "job_id", job.ID, "product", chunk.product,
			"from", chunk.Start.Format(time.DateOnly), "days", chunk.Days, "inserted", counts.Inserted,
			"linked", counts.Linked, "completed_product_days", progress.DoneDays,
			"available_product_days", progress.AvailableDays, "estimated_finish", progress.ETA, "error", err)
		if reportErr != nil {
			return errors.Join(err, reportErr)
		}
		var limit *firms.RateLimitError
		if errors.As(err, &limit) || consecutiveFailures >= 3 {
			return errors.Join(failures...)
		}
		if err != nil {
			if err := w.wait(ctx, 10*time.Second); err != nil {
				return err
			}
		}
	}
	return errors.Join(failures...)
}

func (w *installationBackfillWorker) checkArchiveQueue(ctx context.Context) error {
	var paused bool
	if err := w.db.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM river_queue WHERE name = $1 AND paused_at IS NOT NULL)`, installationBackfillQueue).Scan(&paused); err != nil {
		return err
	}
	if paused {
		return river.JobSnooze(5 * time.Second)
	}
	return nil
}

func archiveWindows(ctx context.Context, products []string, first, last, today time.Time, available availableDays) ([]archiveWindow, error) {
	var windows []archiveWindow
	for _, product := range products {
		if !firms.IsStandard(product) {
			return nil, fmt.Errorf("%s is not a FIRMS standard-processing product", product)
		}
		spFirst, spLast, err := available(ctx, product)
		if err != nil && !errors.Is(err, firms.ErrUnavailable) {
			return nil, fmt.Errorf("check availability for %s: %w", product, err)
		}
		if from, to := maxTime(first, spFirst), minTime(last, spLast); !from.After(to) {
			windows = append(windows, archiveWindow{product, from, to})
		}
		// Use NRT only after the SP watermark and before the live poll's
		// rolling UTC window. Availability for the archive varies by product.
		gapFirst := maxTime(first, spLast.AddDate(0, 0, 1))
		gapLast := minTime(last, today.AddDate(0, 0, -firms.Days))
		if gapFirst.After(gapLast) {
			continue
		}
		nrt := firms.Counterpart(product)
		nrtFirst, nrtLast, err := available(ctx, nrt)
		if errors.Is(err, firms.ErrUnavailable) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("check availability for %s: %w", nrt, err)
		}
		if from, to := maxTime(gapFirst, nrtFirst), minTime(gapLast, nrtLast); !from.After(to) {
			windows = append(windows, archiveWindow{nrt, from, to})
		}
	}
	return windows, nil
}

func finishedArchiveDays(ctx context.Context, db backfillDB, coverage ingestCoverage, window archiveWindow) (map[time.Time]bool, error) {
	rows, err := db.Query(ctx, `
		SELECT window_start, window_end FROM ingest_runs
		WHERE workspace_id IS NULL AND kind = 'backfill' AND source = 'firms'
		  AND coverage_key = $1 AND product = $2 AND status = 'succeeded'
		  AND window_start < $4 AND window_end > $3`,
		coverageKey(coverage.shape), window.product, window.first, window.last.AddDate(0, 0, 1))
	return collectFinishedDays(rows, err, window.first, window.last)
}

// Try fresh chunks before failed ones on a retry. A stretch of bad archive
// responses should not starve every later date if the job has to yield.
func prioritizeUntriedChunks(ctx context.Context, db backfillDB, coverage ingestCoverage, first, last time.Time, chunks []archiveChunk) error {
	rows, err := db.Query(ctx, `
		SELECT DISTINCT product, window_start FROM ingest_runs
		WHERE workspace_id IS NULL AND kind = 'backfill' AND source = 'firms'
		  AND coverage_key = $1 AND status = 'failed' AND window_start >= $2 AND window_start <= $3`,
		coverageKey(coverage.shape), first, last)
	if err != nil {
		return fmt.Errorf("read failed installation backfill runs: %w", err)
	}
	type chunkStart struct {
		product string
		day     time.Time
	}
	starts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (chunkStart, error) {
		var product string
		var start time.Time
		err := row.Scan(&product, &start)
		return chunkStart{product, start.UTC()}, err
	})
	if err != nil {
		return fmt.Errorf("collect failed installation backfill runs: %w", err)
	}
	failed := make(map[chunkStart]bool, len(starts))
	for _, start := range starts {
		failed[start] = true
	}
	wasTried := func(chunk archiveChunk) bool {
		return failed[chunkStart{chunk.product, chunk.Start}]
	}
	sort.SliceStable(chunks, func(i, j int) bool { return !wasTried(chunks[i]) && wasTried(chunks[j]) })
	return nil
}
