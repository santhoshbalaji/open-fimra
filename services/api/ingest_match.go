package main

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
)

//go:embed ingest_match.sql
var ingestMatchSQL string

func matchIngestRun(ctx context.Context, db ingestDB, runID int64) (int, error) {
	var matched int
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, detectionWriteLock); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "DELETE FROM detection_match_runs WHERE ingest_run_id = $1", runID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
			return err
		}
		return tx.QueryRow(ctx, ingestMatchSQL, runID, nil, nil).Scan(&matched)
	})
	if err != nil {
		return 0, fmt.Errorf("match detections from ingest run %d: %w", runID, err)
	}
	return matched, nil
}

// matchDetections matches records stored earlier, such as those that waited
// for the Fire Map to place them in a district.
func matchDetections(ctx context.Context, db ingestDB, ids []int64, times []time.Time) (int, error) {
	var matched int
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, detectionWriteLock); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
			return err
		}
		return tx.QueryRow(ctx, ingestMatchSQL, nil, ids, times).Scan(&matched)
	})
	if err != nil {
		return 0, fmt.Errorf("match %d stored detections: %w", len(ids), err)
	}
	return matched, nil
}

type ingestMatchArgs struct{}

func (ingestMatchArgs) Kind() string { return "ingest_match" }

type ingestMatchWorker struct {
	river.WorkerDefaults[ingestMatchArgs]
	db interface {
		ingestDB
		Query(context.Context, string, ...any) (pgx.Rows, error)
	}
}

func (w *ingestMatchWorker) Work(ctx context.Context, _ *river.Job[ingestMatchArgs]) error {
	rows, err := w.db.Query(ctx, "SELECT ingest_run_id FROM detection_match_runs WHERE retry_after <= clock_timestamp() ORDER BY ingest_run_id LIMIT 100")
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	var failures []error
	for _, id := range ids {
		if _, err := matchIngestRun(ctx, w.db, id); err != nil {
			_, postponeErr := w.db.Exec(ctx, `
				UPDATE detection_match_runs SET retry_after = clock_timestamp() + interval '5 minutes'
				WHERE ingest_run_id = $1
			`, id)
			failures = append(failures, errors.Join(err, postponeErr))
		}
	}
	return errors.Join(failures...)
}
