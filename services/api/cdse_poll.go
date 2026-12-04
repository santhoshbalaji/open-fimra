package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/cdse"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

const (
	cdseOverlap       = 30 * time.Minute
	cdseInitialWindow = 24 * time.Hour
	cdseArchive       = 30 * 24 * time.Hour
)

type cdsePollArgs struct{}

func (cdsePollArgs) Kind() string { return "cdse_poll" }

type cdsePollWorker struct {
	river.WorkerDefaults[cdsePollArgs]
	pool   *pgxpool.Pool
	client *cdse.Client
}

func (*cdsePollWorker) Timeout(*river.Job[cdsePollArgs]) time.Duration { return 8 * time.Minute }

func (w *cdsePollWorker) Work(ctx context.Context, _ *river.Job[cdsePollArgs]) error {
	return pollCDSE(ctx, w.pool, w.client, time.Now().UTC())
}

func addCDSEJobs(pool *pgxpool.Pool, workers *river.Workers, queues map[string]river.QueueConfig, periodic []*river.PeriodicJob) ([]*river.PeriodicJob, error) {
	enabled, err := strconv.ParseBool(envOr("FIMRA_CDSE_ENABLED", "false"))
	if err != nil {
		return nil, errors.New("FIMRA_CDSE_ENABLED must be a boolean")
	}
	if !enabled {
		return periodic, nil
	}
	interval, err := time.ParseDuration(envOr("FIMRA_CDSE_POLL_INTERVAL", "10m"))
	if err != nil || interval < time.Minute || interval > 30*time.Minute {
		return nil, errors.New("FIMRA_CDSE_POLL_INTERVAL must be a duration from 1m to 30m")
	}
	accessKey, err := cdseCredential("FIMRA_CDSE_S3_ACCESS_KEY")
	if err != nil {
		return nil, err
	}
	secretKey, err := cdseCredential("FIMRA_CDSE_S3_SECRET_KEY")
	if err != nil {
		return nil, err
	}
	client := cdse.NewClient(&http.Client{Timeout: 25 * time.Second}, cdse.Catalogue, cdse.ObjectStore, func(req *http.Request) {
		signS3(req, emptyPayloadHash, accessKey, secretKey, "default", time.Now())
	})
	const queue = "cdse"
	queues[queue] = river.QueueConfig{MaxWorkers: 1}
	river.AddWorker(workers, &cdsePollWorker{pool: pool, client: client})
	return append(periodic, river.NewPeriodicJob(
		river.PeriodicInterval(interval),
		func() (river.JobArgs, *river.InsertOpts) {
			return cdsePollArgs{}, &river.InsertOpts{
				Queue: queue, MaxAttempts: 1,
				UniqueOpts: river.UniqueOpts{ByQueue: true, ByState: []rivertype.JobState{
					rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRunning,
					rivertype.JobStateRetryable, rivertype.JobStateScheduled,
				}},
			}
		}, &river.PeriodicJobOpts{RunOnStart: true},
	)), nil
}

func cdseCredential(name string) (string, error) {
	value, file := os.Getenv(name), os.Getenv(name+"_FILE")
	if value != "" && file != "" {
		return "", fmt.Errorf("set only one of %s and %s_FILE", name, name)
	}
	if file != "" {
		data, err := os.ReadFile(file)
		if err != nil {
			return "", fmt.Errorf("could not read %s_FILE", name)
		}
		value = strings.TrimSpace(string(data))
	}
	if value == "" || strings.ContainsAny(value, " \t\r\n\x00") {
		return "", fmt.Errorf("%s or %s_FILE must provide a non-empty key without whitespace", name, name)
	}
	return value, nil
}

func pollCDSE(ctx context.Context, db ingestDB, client *cdse.Client, now time.Time) error {
	coverage, err := loadIngestCoverage(ctx, db)
	if err != nil || coverage.shape == nil {
		return err
	}
	var failures []error
	for _, satellite := range cdse.Satellites {
		if err := pollCDSEProduct(ctx, db, client, satellite, now, coverage); err != nil {
			failures = append(failures, fmt.Errorf("poll %s: %w", cdse.Product(satellite), err))
		}
	}
	return errors.Join(failures...)
}

func pollCDSEProduct(ctx context.Context, db ingestDB, client *cdse.Client, satellite string, now time.Time, coverage ingestCoverage) error {
	product := cdse.Product(satellite)
	var start time.Time
	err := db.QueryRow(ctx, `
		WITH runs AS MATERIALIZED (
		    SELECT window_start, window_end, started_at, id, status, installation_poll, workspace_id, coverage_key
		    FROM ingest_runs
		    WHERE (kind, source, product) = ('poll', 'cdse', $1) AND window_end <= $2
		)
		SELECT GREATEST($3::timestamptz, COALESCE(
		    (SELECT window_end - make_interval(secs => $4) FROM runs
		     WHERE installation_poll AND coverage_key = $6 AND status = 'succeeded'
		     ORDER BY started_at DESC, id DESC LIMIT 1),
		    -- Resume from the least advanced workspace on the first installation poll.
		    (SELECT min(window_end) - make_interval(secs => $4) FROM (
		         SELECT DISTINCT ON (workspace_id) window_end FROM runs
		         WHERE workspace_id IS NOT NULL AND status = 'succeeded'
		           AND NOT EXISTS (SELECT FROM runs WHERE installation_poll AND status = 'succeeded')
		         ORDER BY workspace_id, started_at DESC, id DESC
		     ) legacy),
		    (SELECT window_start FROM runs WHERE coverage_key = $6
		     ORDER BY started_at, id LIMIT 1),
		    (SELECT window_start FROM runs WHERE workspace_id IS NOT NULL
		     AND NOT EXISTS (SELECT FROM runs WHERE installation_poll AND status = 'succeeded') ORDER BY started_at, id LIMIT 1), $5))
	`, product, now, now.Add(-cdseArchive), cdseOverlap.Seconds(), now.Add(-cdseInitialWindow), coverageKey(coverage.shape)).Scan(&start)
	if err != nil {
		return fmt.Errorf("read the CDSE checkpoint: %w", err)
	}
	var granules []fireGranule
	_, err = runIngest(ctx, db, ingestRun{
		Kind: runPoll, Coverage: coverage.shape, Source: cdse.Source, Product: product,
		WindowStart: start, WindowEnd: now, AllowPartial: true, granules: &granules,
	}, func(ctx context.Context) ([]firms.Observation, error) {
		return fetchCDSE(ctx, db, client, satellite, start, now, coverage, &granules)
	})
	return err
}

func fetchCDSE(ctx context.Context, db rowQuerier, client *cdse.Client, satellite string, start, end time.Time, coverage ingestCoverage, receipts *[]fireGranule) ([]firms.Observation, error) {
	var observations []firms.Observation
	granules, err := client.Search(ctx, satellite, start, end, []firms.Bounds{coverage.box})
	for _, g := range granules {
		if len(g.GeoFootprint) == 0 || string(g.GeoFootprint) == "null" {
			err = errors.Join(err, errors.New("CDSE catalogue omitted a granule footprint"))
			continue
		}
		var intersects bool
		if footprintErr := db.QueryRow(ctx, `
			SELECT ST_Intersects(ST_GeomFromEWKB($1), ST_SetSRID(ST_GeomFromGeoJSON($2::jsonb), 4326))
		`, coverage.shape, g.GeoFootprint).Scan(&intersects); footprintErr != nil {
			err = errors.Join(err, fmt.Errorf("check the CDSE granule footprint: %w", footprintErr))
			continue
		}
		if !intersects {
			continue
		}
		records, downloadErr := client.Download(ctx, g)
		if downloadErr != nil {
			err = errors.Join(err, fmt.Errorf("%s: %w", g.Name, downloadErr))
		} else if g.ContentDate.End.After(g.ContentDate.Start) {
			*receipts = append(*receipts, fireGranule{Key: g.S3Path, Start: g.ContentDate.Start,
				End: g.ContentDate.End, GeoJSON: g.GeoFootprint, HasFire: len(records) > 0})
		}
		observations = append(observations, records...)
		if ctx.Err() != nil {
			return observations, ctx.Err()
		}
	}
	return observations, err
}
