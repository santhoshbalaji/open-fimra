package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/pollfetch"
)

//go:embed ingest.sql
var ingestSQL string

type ingestDB interface {
	Begin(context.Context) (pgx.Tx, error)
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

// Kinds of ingest run. Feed health reads only polls.
const (
	runPoll     = "poll"
	runBackfill = "backfill"
	runImport   = "import"
)

type ingestRun struct {
	WorkspaceID *string
	Coverage    []byte
	// An explicit poll without a workspace records an installation fetch.
	// Kind defaults to an import without a workspace and a poll with one.
	Kind        string
	Source      string
	Product     string
	WindowStart time.Time
	WindowEnd   time.Time
	// Synthetic observations belong only to the workspace that replays them.
	WorkspaceOnly bool
	// Successful objects from a multipart poll can be ingested despite a fetch error.
	AllowPartial bool
	granules     *[]fireGranule
	publicFeed   bool
	// apply lets a scan feed commit its manifest, including valid empty scans, with its records.
	apply func(context.Context, pgx.Tx, int64, *ingestCounts) (*time.Time, error)
}

// Public workers store installation observations without projecting them into agency workspaces.
type publicIngestKey struct{}

func workspaceMatching(ctx context.Context) bool {
	return ctx.Value(publicIngestKey{}) == nil
}

type ingestCounts struct {
	Fetched, Inserted, Duplicates, Matched, Linked int
}

type readObservations func(context.Context) ([]firms.Observation, error)

// fetchTiming records when the response arrived and, for comparable live
// polls, when the previous response arrived.
type fetchTiming struct {
	fetchedAt         time.Time
	previousFetchedAt *time.Time
}

func runIngest(ctx context.Context, db ingestDB, run ingestRun, read readObservations) (ingestCounts, error) {
	return runIngestTimed(ctx, db, run, func(ctx context.Context) ([]firms.Observation, fetchTiming, error) {
		observations, err := read(ctx)
		return observations, fetchTiming{}, err
	})
}

func runIngestTimed(ctx context.Context, db ingestDB, run ingestRun, read func(context.Context) ([]firms.Observation, fetchTiming, error)) (ingestCounts, error) {
	var id int64
	var counts ingestCounts
	inferWindow := run.WindowEnd.IsZero()
	if inferWindow {
		run.WindowEnd = time.Now()
		run.WindowStart = run.WindowEnd
	}
	if run.Kind == "" {
		run.Kind = runPoll
		if run.WorkspaceID == nil {
			run.Kind = runImport
		}
	}
	sourcePoll := run.Kind == runPoll && pollfetch.Enabled(ctx)
	err := db.QueryRow(ctx, `
		INSERT INTO ingest_runs (workspace_id, kind, source, product, window_start, window_end, installation_poll, coverage_key)
		VALUES ($1, $2, $3, $4, $5, $6, $2 = 'poll' AND $1::uuid IS NULL, $7) RETURNING id`,
		run.WorkspaceID, run.Kind, run.Source, run.Product, run.WindowStart, run.WindowEnd, coverageKey(run.Coverage)).Scan(&id)
	if err != nil {
		if sourcePoll {
			return counts, pollDBError("start ingest run", err)
		}
		return counts, fmt.Errorf("start ingest run: %w", err)
	}

	observations, timing, readErr := read(ctx)
	var failureClass *pollfetch.Class
	skipped := false
	if sourcePoll && readErr != nil {
		class := pollfetch.Classify(readErr)
		skipped = class == pollfetch.Backoff
		failureClass = &class
	}
	err = readErr
	counts.Fetched = len(observations)
	var latest *time.Time
	for i := range observations {
		if latest == nil || observations[i].ObservedAt.After(*latest) {
			latest = &observations[i].ObservedAt
		}
	}
	if inferWindow && len(observations) > 0 {
		run.WindowStart, run.WindowEnd = observations[0].ObservedAt, observations[0].ObservedAt
		for _, o := range observations[1:] {
			if o.ObservedAt.Before(run.WindowStart) {
				run.WindowStart = o.ObservedAt
			}
			if o.ObservedAt.After(run.WindowEnd) {
				run.WindowEnd = o.ObservedAt
			}
		}
	}
	var bySatellite []byte
	hasGranules := !workspaceMatching(ctx) && run.granules != nil && len(*run.granules) > 0
	if err == nil || (!skipped && run.AllowPartial && (run.apply != nil || len(observations) > 0 || hasGranules) && ctx.Err() == nil) {
		status := "succeeded"
		var message *string
		if readErr != nil {
			status = "failed"
			detail := readErr.Error()
			message = &detail
			timing.previousFetchedAt = nil
		}
		err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			// The response has been read: processing time starts here.
			if timing.fetchedAt.IsZero() {
				if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&timing.fetchedAt); err != nil {
					return fmt.Errorf("read the fetch time: %w", err)
				}
			}
			if run.apply != nil {
				observed, err := run.apply(ctx, tx, id, &counts)
				if err != nil {
					return err
				}
				latest = observed
			} else if err := storeDetectionBatches(ctx, tx, id, run, observations, &counts, &latest, &bySatellite); err != nil {
				return err
			} else if workspaceMatching(ctx) && counts.Inserted > counts.Linked {
				if _, err := tx.Exec(ctx, "INSERT INTO detection_match_runs (ingest_run_id) VALUES ($1)", id); err != nil {
					return fmt.Errorf("queue workspace matching: %w", err)
				}
			}
			if hasGranules {
				if err := storeFireGranules(ctx, tx, run, timing.fetchedAt); err != nil {
					return err
				}
			}
			_, err := tx.Exec(ctx, `
				UPDATE ingest_runs SET status = $10, error_message = $11, finished_at = clock_timestamp(),
				    fetched = $2, inserted = $3, duplicates = $4, window_start = $5, window_end = $6,
				    fetched_at = $7, latest_observed_at = $8, linked = $9, previous_fetched_at = $12,
				    latest_by_satellite = $13, error_class = $14
				WHERE id = $1`, id, counts.Fetched, counts.Inserted, counts.Duplicates, run.WindowStart, run.WindowEnd,
				timing.fetchedAt, latest, counts.Linked, status, message, timing.previousFetchedAt, bySatellite, failureClass)
			if err != nil {
				return fmt.Errorf("finish ingest run: %w", err)
			}
			return nil
		})
		if err != nil && sourcePoll {
			err = pollDBError("commit poll data", err)
			class := pollfetch.Classify(err)
			failureClass = &class
		}
	}
	if err == nil {
		if run.apply == nil && workspaceMatching(ctx) && counts.Inserted > counts.Linked {
			// Commit the feed first. The worker can retry matching if this
			// process exits or the workspace transaction fails.
			counts.Matched, err = matchIngestRun(ctx, db, id)
			if err != nil {
				return counts, errors.Join(err, readErr)
			}
		}
		if readErr != nil {
			return counts, fmt.Errorf("partial ingest run %d: %w", id, readErr)
		}
		return counts, nil
	}

	// The caller may have cancelled the fetch or database work.
	finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	status, message := "failed", err.Error()
	if skipped {
		status, message = "skipped", pollfetch.ErrBackoff.Error()
		counts.Fetched = 0
	}
	if _, recordErr := db.Exec(finish, `
		UPDATE ingest_runs SET status = $6, finished_at = clock_timestamp(),
		    fetched = $2, error_message = $3, window_start = $4, window_end = $5, error_class = $7
		WHERE id = $1 AND status = 'running'`,
		id, counts.Fetched, message, run.WindowStart, run.WindowEnd, status, failureClass); recordErr != nil {
		err = errors.Join(err, fmt.Errorf("record ingest outcome: %w", recordErr))
	} else if skipped {
		return ingestCounts{}, nil
	}
	return ingestCounts{Fetched: counts.Fetched}, fmt.Errorf("ingest run %d: %w", id, err)
}

func pollDBError(operation string, err error) error {
	class := pollfetch.Database
	switch {
	case errors.Is(err, context.Canceled):
		class = pollfetch.Cancelled
	case errors.Is(err, context.DeadlineExceeded):
		class = pollfetch.Timeout
	default:
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) {
			operation += " (SQLSTATE " + pgErr.Code + ")"
		}
	}
	return pollfetch.Wrap(class, operation, err)
}

func (run ingestRun) installationBackfill() bool {
	return run.Kind == runBackfill && run.Source == firms.Source && run.WorkspaceID == nil && len(run.Coverage) > 0
}

func storeDetectionBatches(ctx context.Context, tx pgx.Tx, id int64, run ingestRun, observations []firms.Observation,
	counts *ingestCounts, latest **time.Time, bySatellite *[]byte) error {
	if !run.installationBackfill() && !run.publicFeed {
		return insertDetections(ctx, tx, id, run, observations, counts, latest, bySatellite)
	}
	// Keep the SQL working set bounded, and commit all batches with the
	// successful run marker so a restart never advances a partial chunk.
	const batchSize = 2000
	*counts, *latest = ingestCounts{}, nil
	for len(observations) > 0 {
		size := min(batchSize, len(observations))
		var batch ingestCounts
		var recent *time.Time
		if err := insertDetections(ctx, tx, id, run, observations[:size], &batch, &recent, bySatellite); err != nil {
			return err
		}
		counts.Fetched += batch.Fetched
		counts.Inserted += batch.Inserted
		counts.Duplicates += batch.Duplicates
		counts.Linked += batch.Linked
		if recent != nil && (*latest == nil || recent.After(**latest)) {
			*latest = recent
		}
		observations = observations[size:]
	}
	return nil
}

func insertDetections(ctx context.Context, tx pgx.Tx, runID int64, run ingestRun, observations []firms.Observation, counts *ingestCounts, latest **time.Time, bySatellite *[]byte) error {
	if len(observations) == 0 {
		return nil
	}
	type record struct {
		firms.Observation
		SourceKey       string     `json:"source_key"`
		SourceKeyMinute *time.Time `json:"source_key_minute,omitempty"`
	}
	records := make([]record, 0, len(observations))
	months := make(map[time.Time]struct{})
	first, last := observations[0].ObservedAt, observations[0].ObservedAt
	var scope *string
	if run.WorkspaceOnly {
		if run.WorkspaceID == nil {
			return errors.New("a scoped import needs a workspace")
		}
		scope = run.WorkspaceID
	}
	for _, o := range observations {
		key := o.SourceKey(run.Source, run.Product)
		if scope != nil {
			key = *scope + ":" + key
		}
		row := record{Observation: o, SourceKey: key}
		if o.NativeID == "" || o.NativeIDHasObservedAt {
			minute := o.ObservedAt.UTC().Truncate(time.Minute)
			row.SourceKeyMinute = &minute
		}
		records = append(records, row)
		if o.ObservedAt.Before(first) {
			first = o.ObservedAt
		}
		if o.ObservedAt.After(last) {
			last = o.ObservedAt
		}
		year, month, _ := o.ObservedAt.UTC().Date()
		months[time.Date(year, month, 1, 0, 0, 0, 0, time.UTC)] = struct{}{}
	}
	batch, err := json.Marshal(records)
	if err != nil {
		return fmt.Errorf("encode detections: %w", err)
	}

	// Partition creation locks the parent table. Take the same lock order in
	// every ingest, including concurrent fixture imports and River jobs.
	if _, err := tx.Exec(ctx, detectionWriteLock); err != nil {
		return fmt.Errorf("lock detection ingest: %w", err)
	}
	for month := range months {
		if _, err := tx.Exec(ctx, "SELECT ensure_detection_partition($1::date)", month); err != nil {
			return fmt.Errorf("ensure detection partition for %s: %w", month.Format("2006-01"), err)
		}
	}
	// Keep small spatial batches from spending more time compiling than
	// matching, including on callers' connections outside openPool.
	if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
		return fmt.Errorf("disable JIT for detection ingest: %w", err)
	}
	crossSource, crossProducts := noddCounterparts(run.Source, run.Product)
	// Enclose the per-record two-minute link windows. Round outwards so the
	// batch bounds also enclose timestamps rounded by PostgreSQL's JSON parser.
	const linkWindow = 2 * time.Minute
	linkStart := first.UTC().Truncate(time.Minute).Add(-linkWindow)
	linkEnd := last.UTC().Truncate(time.Minute).Add(time.Minute + linkWindow)
	err = tx.QueryRow(ctx, ingestSQL, batch, run.Source, run.Product, firms.Counterpart(run.Product), runID, scope,
		crossProducts, crossSource, run.Coverage, run.installationBackfill(), linkStart, linkEnd).
		Scan(&counts.Fetched, &counts.Inserted, &counts.Linked, latest, bySatellite)
	if err != nil {
		return fmt.Errorf("insert and link detections: %w", err)
	}
	if run.publicFeed {
		if _, err := tx.Exec(ctx, publicObservationLinksSQL, batch, run.Source, run.Coverage, linkStart, linkEnd); err != nil {
			return fmt.Errorf("link Fire Map observation provenance: %w", err)
		}
	}
	counts.Duplicates = counts.Fetched - counts.Inserted
	return nil
}
