package main

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivertype"
)

// feedCheckInterval is how often feed health is checked.
const feedCheckInterval = 5 * time.Minute

// stuckJobRescueAfter is how long a job can stay running before River's
// rescuer may retry or discard it. A database stall can lose a job's
// completion and leave it running with no worker. The source polls stay
// unique while one is running, so each stall paused them until the rescue:
// an hour with River's default. The rescuer still waits for a job's own
// timeout, so a long backfill is never rescued while it can still run.
const stuckJobRescueAfter = 5 * time.Minute

// abandonedPollRunAfter is the age at which a poll's ingest run that is
// still marked running is closed as failed. It is longer than every poll
// worker's timeout, so only a run whose worker has stopped is closed.
const abandonedPollRunAfter = 30 * time.Minute

type heartbeatArgs struct{}

func (heartbeatArgs) Kind() string { return "heartbeat" }

// heartbeatWorker also closes poll runs left open when a stall or a restart
// stopped their worker before it could record the result. It runs on start,
// so the runs a restart interrupted are closed right away.
type heartbeatWorker struct {
	river.WorkerDefaults[heartbeatArgs]
	db     execDB
	logger *slog.Logger
}

type execDB interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

func (w *heartbeatWorker) Work(ctx context.Context, _ *river.Job[heartbeatArgs]) error {
	closed, err := closeAbandonedPollRuns(ctx, w.db, abandonedPollRunAfter)
	if err != nil {
		return err
	}
	if closed > 0 && w.logger != nil {
		w.logger.Warn("Closed abandoned poll runs", "runs", closed)
	}
	return nil
}

func closeAbandonedPollRuns(ctx context.Context, db execDB, after time.Duration) (int64, error) {
	tag, err := db.Exec(ctx, `
		UPDATE ingest_runs SET status = 'failed', finished_at = clock_timestamp(),
		    error_message = 'poll stopped before it recorded a result'
		WHERE kind = 'poll' AND status = 'running' AND started_at < clock_timestamp() - make_interval(secs => $1)`,
		after.Seconds())
	if err != nil {
		return 0, fmt.Errorf("close abandoned poll runs: %w", err)
	}
	return tag.RowsAffected(), nil
}

// jobErrorLogger logs failed jobs as warnings. River logs them at info,
// which is below the level of the River logger.
type jobErrorLogger struct{ logger *slog.Logger }

func (h jobErrorLogger) HandleError(_ context.Context, job *rivertype.JobRow, err error) *river.ErrorHandlerResult {
	h.logger.Warn("Job failed", "job_id", job.ID, "job_kind", job.Kind, "queue", job.Queue,
		"attempt", job.Attempt, "max_attempts", job.MaxAttempts, "error", err.Error())
	return nil
}

func (h jobErrorLogger) HandlePanic(_ context.Context, job *rivertype.JobRow, panicVal any, trace string) *river.ErrorHandlerResult {
	h.logger.Error("Job panicked", "job_id", job.ID, "job_kind", job.Kind, "queue", job.Queue,
		"panic", fmt.Sprint(panicVal), "trace", trace)
	return nil
}

// minLevelHandler drops records below min. River logs queue counts and
// maintenance runs at info every few seconds.
type minLevelHandler struct {
	slog.Handler
	min slog.Level
}

func (h minLevelHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return level >= h.min && h.Handler.Enabled(ctx, level)
}

func (h minLevelHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return minLevelHandler{Handler: h.Handler.WithAttrs(attrs), min: h.min}
}

func (h minLevelHandler) WithGroup(name string) slog.Handler {
	return minLevelHandler{Handler: h.Handler.WithGroup(name), min: h.min}
}

// newJobClient starts the FIRMS poller and backfill workers when keys is not
// nil. Each poll reads the installation key from settings, so a key
// saved in the wizard takes effect at the next poll without a restart.
func newJobClient(pool *pgxpool.Pool, logger *slog.Logger, keys *firmsKeys, email notificationChannel, push pushSettings) (*river.Client[pgx.Tx], error) {
	return newProfileJobClient(pool, logger, keys, email, push, agencyProfile)
}

func newProfileJobClient(pool *pgxpool.Pool, logger *slog.Logger, keys *firmsKeys, email notificationChannel, push pushSettings, profile string) (*river.Client[pgx.Tx], error) {
	if _, err := configuredIngestBounds(); err != nil {
		return nil, err
	}
	var fireMap *publicFeed
	if profile == agencyProfile {
		var err error
		fireMap, err = readPublicFeed()
		if err != nil {
			return nil, err
		}
	}
	workers := river.NewWorkers()
	river.AddWorker(workers, &heartbeatWorker{db: pool, logger: logger})

	const heartbeat = "heartbeat"
	queues := map[string]river.QueueConfig{heartbeat: {MaxWorkers: 1}}
	periodic := []*river.PeriodicJob{
		river.NewPeriodicJob(
			river.PeriodicInterval(5*time.Minute),
			func() (river.JobArgs, *river.InsertOpts) {
				return heartbeatArgs{}, &river.InsertOpts{Queue: heartbeat}
			},
			&river.PeriodicJobOpts{RunOnStart: true},
		),
	}

	if profile == agencyProfile {
		queues[rematchQueue] = river.QueueConfig{MaxWorkers: 1}
		river.AddWorker(workers, &rematchWorker{pool: pool})
		const ingestMatch = "ingest_match"
		queues[ingestMatch] = river.QueueConfig{MaxWorkers: 1}
		river.AddWorker(workers, &ingestMatchWorker{db: pool})
		periodic = append(periodic, river.NewPeriodicJob(
			river.PeriodicInterval(time.Minute),
			func() (river.JobArgs, *river.InsertOpts) {
				return ingestMatchArgs{}, &river.InsertOpts{Queue: ingestMatch, MaxAttempts: 1,
					UniqueOpts: river.UniqueOpts{ByPeriod: time.Minute}}
			},
			&river.PeriodicJobOpts{RunOnStart: true},
		))

		// Feed health is checked even without a map key: a feed that stopped
		// because its key was removed is a silent failure too.
		const feedHealth = "feed_health"
		queues[feedHealth] = river.QueueConfig{MaxWorkers: 1}
		river.AddWorker(workers, &feedHealthWorker{db: pool, logger: logger, liveProducts: keys.liveProducts()})
		periodic = append(periodic, river.NewPeriodicJob(
			river.PeriodicInterval(feedCheckInterval),
			func() (river.JobArgs, *river.InsertOpts) {
				return feedHealthArgs{}, &river.InsertOpts{
					Queue: feedHealth, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByPeriod: feedCheckInterval},
				}
			},
			&river.PeriodicJobOpts{RunOnStart: true},
		))

		queues[notificationQueue] = river.QueueConfig{MaxWorkers: 1}
		river.AddWorker(workers, &notificationWorker{db: pool, email: email, push: push})
		periodic = append(periodic, river.NewPeriodicJob(
			river.PeriodicInterval(notificationInterval),
			func() (river.JobArgs, *river.InsertOpts) {
				return notificationArgs{}, &river.InsertOpts{
					Queue: notificationQueue, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByPeriod: notificationInterval},
				}
			},
			&river.PeriodicJobOpts{RunOnStart: true},
		))

		if sender, ok := email.(invitationSender); ok {
			queues[invitationEmailQueue] = river.QueueConfig{MaxWorkers: 1}
			river.AddWorker(workers, &invitationEmailWorker{db: pool, sender: sender})
		}
		queues[invitationCleanup] = river.QueueConfig{MaxWorkers: 1}
		river.AddWorker(workers, &invitationCleanupWorker{db: pool})
		periodic = append(periodic, river.NewPeriodicJob(
			river.PeriodicInterval(time.Hour),
			func() (river.JobArgs, *river.InsertOpts) {
				return invitationCleanupArgs{}, &river.InsertOpts{
					Queue: invitationCleanup, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByPeriod: time.Hour},
				}
			},
			&river.PeriodicJobOpts{RunOnStart: true},
		))
	}

	if fireMap != nil {
		periodic = append(periodic, fireMap.addJob(pool, workers, queues))
	}
	if keys != nil {
		const queue = "firms"
		interval := keys.pollSettings.interval
		states := append(rivertype.UniqueOptsByStateDefault(), rivertype.JobStateDiscarded, rivertype.JobStateCancelled)
		// The poller and backfill share one client, and so one rate limiter, per key.
		// The second worker can discard a tick while a slow poll is running.
		queues[queue] = river.QueueConfig{MaxWorkers: 2}
		river.AddWorker(workers, &firmsPollWorker{pool: pool, keys: keys, publicFeed: fireMap})
		if profile == agencyProfile {
			// Backfill has its own queue so that a long backfill never delays a poll.
			queues[backfillQueue] = river.QueueConfig{MaxWorkers: 1}
			river.AddWorker(workers, &firmsBackfillWorker{db: pool, keys: keys})
		} else if profile == publicProfile {
			budget, err := installationBackfillBudget()
			if err != nil {
				return nil, err
			}
			queues[installationBackfillQueue] = river.QueueConfig{MaxWorkers: 1}
			river.AddWorker(workers, &installationBackfillWorker{
				db: pool, keys: keys, budget: budget, logger: logger, wait: waitForArchive,
			})
		}
		periodic = append(periodic, river.NewPeriodicJob(
			river.PeriodicInterval(interval),
			func() (river.JobArgs, *river.InsertOpts) {
				return firmsPollArgs{}, &river.InsertOpts{
					Queue: queue, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByPeriod: interval, ByState: states},
				}
			},
			&river.PeriodicJobOpts{RunOnStart: true},
		))
	}
	periodic, err := addNODDJobs(pool, workers, queues, periodic, fireMap)
	if err != nil {
		return nil, err
	}
	periodic, err = addCDSEJobs(pool, workers, queues, periodic)
	if err != nil {
		return nil, err
	}
	periodic, err = addLSASAFJobs(pool, workers, queues, periodic)
	if err != nil {
		return nil, err
	}
	cfg := &river.Config{
		Logger:               slog.New(minLevelHandler{Handler: logger.Handler(), min: slog.LevelWarn}),
		ErrorHandler:         jobErrorLogger{logger: logger},
		Queues:               queues,
		Workers:              workers,
		PeriodicJobs:         periodic,
		RescueStuckJobsAfter: stuckJobRescueAfter,
	}
	if profile == publicProfile {
		cfg.Middleware = []rivertype.Middleware{river.WorkerMiddlewareFunc(
			func(ctx context.Context, _ *rivertype.JobRow, work func(context.Context) error) error {
				return work(context.WithValue(ctx, publicIngestKey{}, true))
			},
		)}
	}
	return river.NewClient(riverpgxv5.New(pool), cfg)
}
