package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

func parseArchiveRequest(args []string, today time.Time) (installationBackfillArgs, error) {
	flags := flag.NewFlagSet("backfill", flag.ContinueOnError)
	from := flags.String("from", "2024-02-01", "first UTC day, as YYYY-MM-DD")
	to := flags.String("to", today.Format(time.DateOnly), "last UTC day, as YYYY-MM-DD, included")
	products := flags.String("products", envOr("FIMRA_FIRMS_BACKFILL_PRODUCTS", firms.DefaultBackfillProducts),
		"comma-separated FIRMS standard-processing products")
	if err := flags.Parse(args); err != nil {
		return installationBackfillArgs{}, err
	}
	if flags.NArg() != 0 {
		return installationBackfillArgs{}, errors.New("backfill takes no positional arguments")
	}
	first, firstErr := time.Parse(time.DateOnly, *from)
	last, lastErr := time.Parse(time.DateOnly, *to)
	if firstErr != nil || lastErr != nil || first.After(last) || last.After(today) {
		return installationBackfillArgs{}, errors.New("backfill dates must be YYYY-MM-DD and satisfy from <= to <= today (UTC)")
	}
	req := installationBackfillArgs{From: *from, To: *to}
	for _, product := range strings.Split(*products, ",") {
		product = strings.TrimSpace(product)
		if !firms.IsStandard(product) {
			return installationBackfillArgs{}, fmt.Errorf("%q is not a FIRMS standard-processing product", product)
		}
		req.Products = append(req.Products, product)
	}
	slices.Sort(req.Products)
	req.Products = slices.Compact(req.Products)
	return req, nil
}

func installationBackfillCommand(ctx context.Context, cfg config, args []string) error {
	if cfg.profile != publicProfile || cfg.databaseURL == "" {
		return errors.New("backfill requires FIMRA_PROFILE=public and a dedicated FIMRA_DATABASE_URL")
	}
	action := "queue"
	if len(args) > 0 && slices.Contains([]string{"status", "pause", "resume"}, args[0]) {
		action, args = args[0], args[1:]
	}
	var req installationBackfillArgs
	var statusID int64
	switch action {
	case "queue":
		var err error
		req, err = parseArchiveRequest(args, firms.Day(time.Now()))
		if err != nil {
			return err
		}
		box, err := configuredIngestBounds()
		if err != nil {
			return err
		}
		if box == nil {
			return errors.New("FIMRA_INGEST_BOUNDS is required for installation backfill")
		}
		req.Bounds = *box
	case "status":
		if len(args) == 1 {
			var err error
			statusID, err = strconv.ParseInt(args[0], 10, 64)
			if err != nil || statusID < 1 {
				return errors.New("backfill status takes an optional positive job ID")
			}
		} else if len(args) > 1 {
			return errors.New("backfill status takes an optional job ID")
		}
	default:
		if len(args) != 0 {
			return fmt.Errorf("backfill %s takes no arguments", action)
		}
	}

	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	pool, err := openPool(ctx, cfg.databaseURL)
	if err != nil {
		return errors.New("could not configure the public database connection from FIMRA_DATABASE_URL")
	}
	defer pool.Close()
	if err := checkPublicDatabase(ctx, pool); err != nil {
		return err
	}
	if action == "status" {
		var status json.RawMessage
		err := pool.QueryRow(ctx, `
			SELECT jsonb_build_object('job_id', j.id, 'state', j.state, 'request', j.args,
				'attempt', j.attempt, 'scheduled_at', j.scheduled_at, 'queue_paused', q.paused_at IS NOT NULL,
				'progress', p.progress, 'last_error', j.errors[cardinality(j.errors)]->>'error')
			FROM river_job j
			LEFT JOIN installation_backfill_progress p ON p.job_id = j.id
			LEFT JOIN river_queue q ON q.name = j.queue
			WHERE j.kind = $1 AND ($2::bigint = 0 OR j.id = $2)
			ORDER BY j.id DESC LIMIT 1`, installationBackfillQueue, statusID).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return errors.New("no installation backfill job found")
		}
		if err != nil {
			return err
		}
		encoder := json.NewEncoder(os.Stdout)
		encoder.SetIndent("", "  ")
		return encoder.Encode(status)
	}

	client, err := river.NewClient(riverpgxv5.New(pool), &river.Config{})
	if err != nil {
		return err
	}
	switch action {
	case "pause":
		return client.QueuePause(ctx, installationBackfillQueue, nil)
	case "resume":
		return client.QueueResume(ctx, installationBackfillQueue, nil)
	}
	result, err := client.Insert(ctx, req, nil)
	if err != nil {
		return fmt.Errorf("queue the installation backfill: %w", err)
	}
	if result.UniqueSkippedAsDuplicate {
		fmt.Printf("Installation backfill job %d is already active. Use backfill status %d to see its request.\n", result.Job.ID, result.Job.ID)
	} else {
		fmt.Printf("Queued installation backfill job %d.\n", result.Job.ID)
	}
	return nil
}
