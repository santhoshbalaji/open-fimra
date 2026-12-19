package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/lsasaf"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/pollfetch"
)

//go:embed lsasaf_ingest.sql
var lsasafIngestSQL string

//go:embed lsasaf_promote.sql
var lsasafPromoteSQL string

const lsasafWindow = 24 * time.Hour

type lsasafRule struct {
	hits, scans int
}

type lsasafPollArgs struct{}

func (lsasafPollArgs) Kind() string { return "lsasaf_poll" }

type lsasafPollWorker struct {
	river.WorkerDefaults[lsasafPollArgs]
	pool     *pgxpool.Pool
	client   *lsasaf.Client
	rule     lsasafRule
	interval time.Duration
	minutes  hourlyPollSchedule
}

func (*lsasafPollWorker) Timeout(*river.Job[lsasafPollArgs]) time.Duration { return 8 * time.Minute }

func (w *lsasafPollWorker) Work(ctx context.Context, job *river.Job[lsasafPollArgs]) error {
	if len(w.minutes) > 1 {
		skip, err := skipLSASAFFallback(ctx, w.pool, job.Queue, w.minutes, job.ScheduledAt)
		if err != nil || skip {
			return err
		}
	}
	return pollLSASAF(ctx, w.pool, w.client, w.rule, w.interval, time.Now().UTC())
}

func skipLSASAFFallback(ctx context.Context, db rowQuerier, queue string, minutes hourlyPollSchedule, slot time.Time) (bool, error) {
	previous := minutes.previousProbes(slot)
	if len(previous) == 0 {
		return false, nil
	}
	coverage, err := loadIngestCoverage(ctx, db)
	if err != nil || coverage.shape == nil {
		return false, err
	}

	// The hourly batch ends at :00 and includes the preceding three
	// quarter-hour scans. A successful empty scan also marks coverage.
	hour := slot.UTC().Truncate(time.Hour)
	batch := []time.Time{hour, hour.Add(-lsasaf.Cadence), hour.Add(-2 * lsasaf.Cadence), hour.Add(-3 * lsasaf.Cadence)}
	var skip bool
	err = db.QueryRow(ctx, `
		SELECT COALESCE((
			SELECT state = 'completed' FROM river_job
			WHERE kind = $1 AND queue = $2 AND scheduled_at = ANY($3::timestamptz[])
			ORDER BY scheduled_at DESC, id DESC LIMIT 1
		), false) AND (
			SELECT count(*) = 4 FROM lsasaf_feed_scans
			WHERE slot = ANY($4::timestamptz[]) AND $5::bytea = ANY(coverage_keys)
		)
	`, (lsasafPollArgs{}).Kind(), queue, previous, batch, coverageKey(coverage.shape)).Scan(&skip)
	if err != nil {
		return false, fmt.Errorf("check LSA SAF fallback: %w", err)
	}
	return skip, nil
}

func addLSASAFJobs(pool *pgxpool.Pool, workers *river.Workers, queues map[string]river.QueueConfig, periodic []periodicJob) ([]periodicJob, error) {
	enabled, err := strconv.ParseBool(envOr("FIMRA_LSASAF_ENABLED", "false"))
	if err != nil {
		return nil, errors.New("FIMRA_LSASAF_ENABLED must be a boolean")
	}
	minutes, err := readLSASAFPollMinutes()
	if err != nil {
		return nil, err
	}
	if !enabled {
		return periodic, nil
	}
	interval, err := readPollInterval("FIMRA_LSASAF_POLL_INTERVAL", "5m", 15*time.Minute)
	if err != nil {
		return nil, err
	}
	hits, hitsErr := strconv.Atoi(envOr("FIMRA_LSASAF_PERSISTENCE_HITS", "2"))
	scans, scansErr := strconv.Atoi(envOr("FIMRA_LSASAF_PERSISTENCE_SCANS", "3"))
	if hitsErr != nil || scansErr != nil || hits < 2 || hits > scans || scans > 8 {
		return nil, errors.New("LSA SAF persistence requires 2 to 8 hits within at most 8 consecutive scans")
	}
	username := os.Getenv("FIMRA_LSASAF_USERNAME")
	password := os.Getenv("FIMRA_LSASAF_PASSWORD")
	if path := os.Getenv("FIMRA_LSASAF_PASSWORD_FILE"); path != "" {
		if password != "" {
			return nil, errors.New("configure only one LSA SAF password setting")
		}
		secret, err := os.ReadFile(path)
		if err != nil {
			return nil, errors.New("could not read FIMRA_LSASAF_PASSWORD_FILE")
		}
		password = strings.TrimRight(string(secret), "\r\n")
	}
	if username == "" || strings.Contains(username, ":") || password == "" {
		return nil, errors.New("LSA SAF needs a username and password")
	}
	const queue = "lsasaf"
	queues[queue] = river.QueueConfig{MaxWorkers: 1}
	river.AddWorker(workers, &lsasafPollWorker{
		pool: pool, client: lsasaf.NewClient(lsasaf.Endpoint, username, password, &http.Client{Timeout: 15 * time.Second}),
		rule: lsasafRule{hits, scans}, interval: interval, minutes: minutes,
	})
	opts := river.InsertOpts{
		Queue: queue, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByQueue: true},
	}
	if len(minutes) > 0 {
		return append(periodic, newScheduledPeriodicJob(minutes, time.Minute, lsasafPollArgs{}, opts)), nil
	}
	return append(periodic, newPeriodicJob(interval, lsasafPollArgs{}, opts)), nil
}

type lsasafScan struct {
	slot   time.Time
	pixels []lsasaf.Pixel
}

type lsasafDB interface {
	ingestDB
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func pollLSASAF(ctx context.Context, db lsasafDB, client *lsasaf.Client, rule lsasafRule, interval time.Duration, now time.Time) error {
	coverage, err := loadIngestCoverage(ctx, db)
	if err != nil || coverage.shape == nil {
		return err
	}
	ctx = pollfetch.Enable(ctx)
	start := now.Add(-lsasafWindow)
	rows, err := db.Query(ctx, `
		SELECT slot, $2::bytea = ANY(coverage_keys)
		FROM lsasaf_feed_scans WHERE slot >= $1
	`, start, coverageKey(coverage.shape))
	if err != nil {
		return pollDBError("read the installation LSA SAF manifest", err)
	}
	known := make(map[time.Time]bool)
	for rows.Next() {
		var slot time.Time
		var complete bool
		if err := rows.Scan(&slot, &complete); err != nil {
			rows.Close()
			return err
		}
		known[slot.UTC()] = complete
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var previousPoll *time.Time
	err = db.QueryRow(ctx, `
		SELECT (SELECT CASE WHEN status = 'succeeded' THEN window_end END
		        FROM ingest_runs WHERE installation_poll AND (kind, source, product) = ('poll', 'lsasaf', $1)
		        ORDER BY started_at DESC, id DESC LIMIT 1)
	`, lsasaf.Product).Scan(&previousPoll)
	if err != nil {
		return err
	}

	var scans []lsasafScan
	var listedSlots []time.Time
	var listedAt time.Time
	run := ingestRun{
		Kind: runPoll, Coverage: coverage.shape, Source: lsasaf.Source, Product: lsasaf.Product,
		WindowStart: start, WindowEnd: now, AllowPartial: true,
		apply: func(ctx context.Context, tx pgx.Tx, runID int64, counts *ingestCounts) (*time.Time, error) {
			return storeLSASAFScans(ctx, tx, coverage.shape, listedSlots, listedAt, scans, runID, counts)
		},
	}
	_, ingestErr := runIngestTimed(ctx, db, run, func(ctx context.Context) ([]firms.Observation, fetchTiming, error) {
		fetchCtx, cancel := context.WithTimeout(ctx, 3*time.Minute)
		defer cancel()
		slots, readErr := client.List(fetchCtx, start, now)
		listedAt = time.Now().UTC()
		var retry bool
		for _, slot := range slots {
			complete, listedBefore := known[slot]
			if complete {
				continue
			}
			retry = retry || listedBefore
			listedSlots = append(listedSlots, slot)
		}
		for _, slot := range slices.Backward(listedSlots) {
			pixels, err := client.Fetch(fetchCtx, slot, func(pixel lsasaf.Pixel) bool {
				return footprintInBox(pixel, coverage.box)
			})
			switch {
			case err == nil:
				scans = append(scans, lsasafScan{slot, pixels})
			case !errors.Is(err, lsasaf.ErrMissing):
				readErr = errors.Join(readErr, fmt.Errorf("LSA SAF slot %s: %w", slot.Format(time.RFC3339), err))
			}
			if fetchCtx.Err() != nil || errors.Is(err, pollfetch.ErrBackoff) {
				break
			}
		}
		timing := fetchTiming{fetchedAt: time.Now().UTC()}
		if readErr == nil && !retry && len(scans) == len(listedSlots) && previousPoll != nil {
			if gap := now.Sub(*previousPoll); gap > 0 && gap <= 2*interval && previousPoll.Before(timing.fetchedAt) {
				timing.previousFetchedAt = previousPoll
			}
		}
		return nil, timing, readErr
	})

	if !workspaceMatching(ctx) {
		return ingestErr
	}

	// Project validated scans after the installation commit. Pending scans
	// remain identifiable per workspace if matching fails or a workspace is new.
	return errors.Join(ingestErr, matchLSASAFScans(ctx, db, start, now, rule))
}

type lsasafRecord struct {
	firms.Observation
	Key       string          `json:"source_key"`
	Line      int             `json:"line"`
	Pixel     int             `json:"pixel"`
	Footprint json.RawMessage `json:"footprint"`
}

func footprintInBox(pixel lsasaf.Pixel, box firms.Bounds) bool {
	west, east := pixel.Footprint[0][0], pixel.Footprint[0][0]
	south, north := pixel.Footprint[0][1], pixel.Footprint[0][1]
	for _, v := range pixel.Footprint[1:] {
		west, east = min(west, v[0]), max(east, v[0])
		south, north = min(south, v[1]), max(north, v[1])
	}
	return west <= box.East && east >= box.West && south <= box.North && north >= box.South
}

func storeLSASAFScans(ctx context.Context, tx pgx.Tx, coverage []byte, listedSlots []time.Time, listedAt time.Time,
	scans []lsasafScan, runID int64, counts *ingestCounts) (*time.Time, error) {
	if len(listedSlots) == 0 {
		return nil, nil
	}
	// Store detections before the agency transaction, using the same lock as
	// the other feeds when creating monthly partitions.
	if _, err := tx.Exec(ctx, detectionWriteLock); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO lsasaf_feed_scans (slot, first_listed_at)
		SELECT slot, $2 FROM unnest($1::timestamptz[]) AS listed(slot) ORDER BY slot ON CONFLICT DO NOTHING`,
		listedSlots, listedAt); err != nil {
		return nil, err
	}
	var latest *time.Time
	key := coverageKey(coverage)
	for _, scan := range slices.Backward(scans) {
		tag, err := tx.Exec(ctx, `
			UPDATE lsasaf_feed_scans
			SET coverage_keys = array_append(coverage_keys, $3::bytea),
			    validated_at = COALESCE(validated_at, clock_timestamp()),
			    ingest_run_id = COALESCE(ingest_run_id, $2)
			WHERE slot = $1 AND NOT $3::bytea = ANY(coverage_keys)
		`, scan.slot, runID, key)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() == 0 || len(scan.pixels) == 0 {
			continue
		}
		records := make([]lsasafRecord, 0, len(scan.pixels))
		for _, pixel := range scan.pixels {
			records = append(records, lsasafRecord{pixel.Observation,
				pixel.Observation.SourceKey(lsasaf.Source, lsasaf.Product), pixel.Line, pixel.Column, pixel.Geometry()})
		}
		batch, err := json.Marshal(records)
		if err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, "SELECT ensure_detection_partition(($1::timestamptz AT TIME ZONE 'UTC')::date)", scan.slot); err != nil {
			return nil, err
		}
		var fetched, inserted int
		err = tx.QueryRow(ctx, `
			SELECT fetched, inserted FROM store_lsasaf_pixels($1, $2, $3, ST_GeomFromEWKB($4))
		`, scan.slot, batch, runID, coverage).Scan(&fetched, &inserted)
		if err != nil {
			return nil, fmt.Errorf("store LSA SAF pixels: %w", err)
		}
		counts.Fetched += fetched
		counts.Inserted += inserted
		counts.Duplicates += fetched - inserted
		if fetched > 0 {
			slot := scan.slot
			latest = &slot
		}
	}
	return latest, nil
}

func matchLSASAFScans(ctx context.Context, db lsasafDB, start, now time.Time, rule lsasafRule) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, detectionWriteLock); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO lsasaf_scans (workspace_id, slot, first_listed_at)
			SELECT w.id, s.slot, s.first_listed_at FROM workspaces w
			CROSS JOIN lsasaf_feed_scans s
			WHERE w.kind <> 'national' AND w.boundary IS NOT NULL AND NOT ST_IsEmpty(w.boundary)
			  AND workspace_matching_enabled(w.settings) AND s.slot BETWEEN $1 AND $2
			ON CONFLICT DO NOTHING
		`, start, now)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT w.id::text, s.slot
			FROM lsasaf_scans m
			JOIN lsasaf_feed_scans s ON s.slot = m.slot AND s.validated_at IS NOT NULL
			JOIN workspaces w ON w.id = m.workspace_id
			WHERE m.validated_at IS NULL AND m.slot BETWEEN $1 AND $2
			  AND w.kind <> 'national' AND workspace_matching_enabled(w.settings)
			ORDER BY w.id, s.slot
		`, start, now)
		if err != nil {
			return err
		}
		type pendingScan struct {
			Workspace string
			Slot      time.Time
		}
		pending, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pendingScan])
		if err != nil {
			return err
		}
		for _, scan := range pending {
			if _, err := tx.Exec(ctx, lsasafIngestSQL, scan.Workspace, scan.Slot); err != nil {
				return fmt.Errorf("match LSA SAF footprints: %w", err)
			}
		}
		for len(pending) > 0 {
			i := 1
			first := pending[0]
			for i < len(pending) && pending[i].Workspace == first.Workspace {
				i++
			}
			if _, err := tx.Exec(ctx, "SELECT lsasaf_link_existing($1,$2,$3)", first.Workspace, first.Slot, pending[i-1].Slot); err != nil {
				return fmt.Errorf("link LSA SAF watches: %w", err)
			}
			if _, err := tx.Exec(ctx, lsasafPromoteSQL, first.Workspace, now, rule.hits, rule.scans); err != nil {
				return fmt.Errorf("promote LSA SAF watches: %w", err)
			}
			pending = pending[i:]
		}
		return nil
	})
}
