package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/pollfetch"
)

const defaultFIRMSPollInterval = 5 * time.Minute

type firmsPollSettings struct {
	enabled  bool
	interval time.Duration
	products []string
}

func defaultFIRMSProducts() []string {
	return strings.Split(firms.DefaultPollProducts, ",")
}

func firmsPollProducts(raw string) ([]string, error) {
	if raw == "" {
		return defaultFIRMSProducts(), nil
	}
	allowed := defaultFIRMSProducts()
	var products []string
	for _, value := range strings.Split(raw, ",") {
		product := strings.TrimSpace(value)
		if !slices.Contains(allowed, product) || slices.Contains(products, product) {
			return nil, fmt.Errorf("FIMRA_FIRMS_POLL_PRODUCTS must list distinct products from %s", firms.DefaultPollProducts)
		}
		products = append(products, product)
	}
	return products, nil
}

func readFIRMSPollSettings() (firmsPollSettings, error) {
	enabled, err := strconv.ParseBool(envOr("FIMRA_FIRMS_POLL_ENABLED", "true"))
	if err != nil {
		return firmsPollSettings{}, errors.New("FIMRA_FIRMS_POLL_ENABLED must be a boolean")
	}
	interval, err := time.ParseDuration(envOr("FIMRA_FIRMS_POLL_INTERVAL", defaultFIRMSPollInterval.String()))
	if err != nil || interval < time.Minute {
		return firmsPollSettings{}, errors.New("FIMRA_FIRMS_POLL_INTERVAL must be a duration of at least one minute, such as 5m")
	}
	products, err := firmsPollProducts(envOr("FIMRA_FIRMS_POLL_PRODUCTS", ""))
	return firmsPollSettings{enabled: enabled, interval: interval, products: products}, err
}

type firmsPollArgs struct{}

func (firmsPollArgs) Kind() string { return "firms_poll" }

type firmsPollWorker struct {
	river.WorkerDefaults[firmsPollArgs]
	pool       *pgxpool.Pool
	keys       *firmsKeys
	publicFeed *publicFeed

	mu       sync.Mutex
	previous map[pollFeed]time.Time
}

func (*firmsPollWorker) Timeout(*river.Job[firmsPollArgs]) time.Duration {
	return 14 * time.Minute
}

func (w *firmsPollWorker) Work(ctx context.Context, job *river.Job[firmsPollArgs]) error {
	// A late tick is disposable. A second worker can discard ticks while an
	// earlier poll is still running.
	if time.Since(job.ScheduledAt) >= w.keys.pollSettings.interval || !w.mu.TryLock() {
		return nil
	}
	defer w.mu.Unlock()
	if w.publicFeed.preferred(ctx, w.pool) {
		w.previous = nil
		return nil
	}

	conn, err := w.pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	if time.Since(job.ScheduledAt) >= w.keys.pollSettings.interval {
		return nil
	}
	var locked bool
	const lock = "hashtext('open-fimra:firms-poll')"
	if err := conn.QueryRow(ctx, "SELECT pg_try_advisory_lock("+lock+")").Scan(&locked); err != nil {
		// An interrupted query may have acquired the session lock.
		discardFIRMSPollConn(ctx, conn)
		return err
	}
	if !locked {
		w.previous = nil
		return nil
	}
	defer func() {
		unlock, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, err := conn.Exec(unlock, "SELECT pg_advisory_unlock("+lock+")"); err != nil {
			discardFIRMSPollConn(ctx, conn)
		}
	}()
	return w.poll(ctx, conn, time.Now())
}

func discardFIRMSPollConn(ctx context.Context, conn *pgxpool.Conn) {
	closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_ = conn.Hijack().Close(closeCtx)
}

type pollFeed struct {
	key     [32]byte
	area    [32]byte
	product string
}

func (w *firmsPollWorker) poll(ctx context.Context, db ingestDB, now time.Time) error {
	ctx = pollfetch.Enable(ctx)
	previous := w.previous
	w.previous = make(map[pollFeed]time.Time)
	coverage, err := loadIngestCoverage(ctx, db)
	if err != nil || coverage.shape == nil {
		return err
	}
	key, source, keyErr := w.keys.keyFrom(ctx, db)
	if source == keyMissing {
		return nil
	}
	client := w.keys.client(key)
	keyDigest, areaDigest := sha256.Sum256([]byte(key)), sha256.Sum256(coverage.shape)
	now = now.UTC()
	var failures []error
	for _, product := range w.keys.pollSettings.products {
		if ctx.Err() != nil {
			return errors.Join(append(failures, ctx.Err())...)
		}
		feed := pollFeed{keyDigest, areaDigest, product}
		run := ingestRun{Kind: runPoll, Coverage: coverage.shape, Source: firms.Source, Product: product,
			WindowStart: firms.Day(now).AddDate(0, 0, 1-firms.Days), WindowEnd: now}
		var fetchedAt time.Time
		_, err := runIngestTimed(ctx, db, run, func(ctx context.Context) ([]firms.Observation, fetchTiming, error) {
			if keyErr != nil {
				return nil, fetchTiming{}, keyErr
			}
			observations, err := client.Fetch(ctx, product, coverage.box)
			if err != nil {
				return nil, fetchTiming{}, err
			}
			if err := db.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&fetchedAt); err != nil {
				return nil, fetchTiming{}, pollDBError("read the FIRMS fetch time", err)
			}
			timing := fetchTiming{fetchedAt: fetchedAt}
			prior := previous[feed]
			gap, interval := fetchedAt.Sub(prior), w.keys.pollSettings.interval
			// Missed polls, restarts and coverage or key changes reset the baseline.
			if !prior.IsZero() && gap > 0 && gap <= 2*interval {
				timing.previousFetchedAt = &prior
			}
			return observations, timing, nil
		})
		if err != nil {
			failures = append(failures, fmt.Errorf("poll %s: %w", product, err))
			continue
		}
		if !fetchedAt.IsZero() {
			w.previous[feed] = fetchedAt
		}
	}
	return errors.Join(failures...)
}
