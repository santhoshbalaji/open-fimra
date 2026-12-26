package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

// The first day with NOAA records. No earlier day can have a missing pair.
const firstCopyDay = "2026-11-27"

// The window of the rule before migration 00088, for the report only.
const oldCopyWindowSeconds = 120

type recountCopiesRequest struct {
	first, last  time.Time
	dryRun, undo bool
	links        string
	pause        time.Duration
}

func parseRecountCopies(args []string, today time.Time) (recountCopiesRequest, error) {
	var req recountCopiesRequest
	flags := flag.NewFlagSet("recount-copies", flag.ContinueOnError)
	from := flags.String("from", firstCopyDay, "first UTC day, as YYYY-MM-DD")
	to := flags.String("to", today.Format(time.DateOnly), "last UTC day, as YYYY-MM-DD, included")
	flags.BoolVar(&req.dryRun, "dry-run", false, "read only, and print what would change")
	flags.BoolVar(&req.undo, "undo", false, "remove only the links that the -links file names")
	flags.StringVar(&req.links, "links", "", "file that keeps each added link")
	flags.DurationVar(&req.pause, "pause", 2*time.Second, "time between two days")
	if err := flags.Parse(args); err != nil {
		return req, err
	}
	if flags.NArg() != 0 {
		return req, errors.New("recount-copies takes no positional arguments")
	}
	if req.dryRun && req.undo {
		return req, errors.New("choose -dry-run or -undo, not both")
	}
	if !req.dryRun && req.links == "" {
		return req, errors.New("recount-copies needs -links FILE, so that you can undo it")
	}
	if req.pause < 0 {
		return req, errors.New("-pause must not be negative")
	}
	var firstErr, lastErr error
	req.first, firstErr = time.Parse(time.DateOnly, *from)
	req.last, lastErr = time.Parse(time.DateOnly, *to)
	earliest, _ := time.Parse(time.DateOnly, firstCopyDay)
	if firstErr != nil || lastErr != nil || req.first.Before(earliest) || req.first.After(req.last) || req.last.After(today) {
		return req, fmt.Errorf("the days must be YYYY-MM-DD and satisfy %s <= from <= to <= today (UTC)", firstCopyDay)
	}
	return req, nil
}

func recountCopiesCommand(ctx context.Context, cfg config, args []string) error {
	if cfg.profile != publicProfile || cfg.databaseURL == "" {
		return errors.New("recount-copies requires FIMRA_PROFILE=public and a dedicated FIMRA_DATABASE_URL")
	}
	req, err := parseRecountCopies(args, firms.Day(time.Now()))
	if err != nil {
		return err
	}
	pool, err := openPool(ctx, cfg.databaseURL)
	if err != nil {
		return errors.New("could not configure the public database connection from FIMRA_DATABASE_URL")
	}
	defer pool.Close()
	if err := checkPublicDatabase(ctx, pool); err != nil {
		return err
	}
	if req.undo {
		return undoCopies(ctx, pool, req, os.Stdout)
	}
	return recountCopies(ctx, pool, req, os.Stdout)
}

// addedCopyLink is one line of the links file. It names the stored row
// exactly, so an undo cannot remove a link that something else added.
type addedCopyLink struct {
	DetectionID       int64     `json:"detection_id"`
	ObservedAt        time.Time `json:"observed_at"`
	PrimaryID         int64     `json:"primary_id"`
	PrimaryObservedAt time.Time `json:"primary_observed_at"`
	LinkedAt          time.Time `json:"linked_at"`
}

type copyDayResult struct {
	records, pairs, insideOldWindow, differentReadings int
	// Existing pairs stay as they are. The full rule would choose another partner for these.
	otherChoice int
	// Pairs that need a change of existing links. The recount leaves them alone.
	left int
}

func (r copyDayResult) String() string {
	return fmt.Sprintf("%d records, %d new pairs (%d inside the old two minutes, %d with different readings), "+
		"%d existing pairs would choose another partner, %d left alone",
		r.records, r.pairs, r.insideOldWindow, r.differentReadings, r.otherChoice, r.left)
}

func recountCopies(ctx context.Context, db ingestDB, req recountCopiesRequest, out io.Writer) error {
	var links *os.File
	if !req.dryRun {
		var err error
		links, err = os.OpenFile(req.links, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return fmt.Errorf("open the links file: %w", err)
		}
		defer links.Close()
	}
	var total copyDayResult
	end := req.last.AddDate(0, 0, 1)
	for day := req.first; day.Before(end); day = day.AddDate(0, 0, 1) {
		var result copyDayResult
		err := retryCopyLock(ctx, func() (err error) {
			result, err = recountCopyDay(ctx, db, day, req.first, end, links)
			return err
		})
		if err != nil {
			return fmt.Errorf("recount %s: %w", day.Format(time.DateOnly), err)
		}
		fmt.Fprintf(out, "%s: %s\n", day.Format(time.DateOnly), result)
		total.records += result.records
		total.pairs += result.pairs
		total.insideOldWindow += result.insideOldWindow
		total.differentReadings += result.differentReadings
		total.otherChoice += result.otherChoice
		total.left += result.left
		if err := pauseCopies(ctx, req.pause); err != nil {
			return err
		}
	}
	state := "Added"
	if req.dryRun {
		state = "Dry run, nothing changed"
	}
	fmt.Fprintf(out, "%s. All days: %s\n", state, total)
	return nil
}

func pauseCopies(ctx context.Context, pause time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(pause):
		return nil
	}
}

// retryCopyLock tries again when a live poll holds the ingest lock for long.
func retryCopyLock(ctx context.Context, work func() error) error {
	for attempt := 1; ; attempt++ {
		err := work()
		var pgErr *pgconn.PgError
		if attempt == 10 || !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
			return err
		}
		if err := pauseCopies(ctx, 5*time.Second); err != nil {
			return err
		}
	}
}

func startCopyWork(ctx context.Context, db ingestDB, write bool) (pgx.Tx, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	statements := []string{"SET LOCAL jit = off", "SET LOCAL lock_timeout = '5s'", "SET LOCAL statement_timeout = '60s'"}
	if write {
		statements = append(statements, detectionWriteLock)
	} else {
		statements = append(statements, "SET LOCAL transaction_read_only = on")
	}
	for _, statement := range statements {
		if _, err := tx.Exec(ctx, statement); err != nil {
			_ = tx.Rollback(ctx)
			return nil, err
		}
	}
	return tx, nil
}

// recountCopyDay adds the missing pairs of one UTC day in one transaction. It
// never changes or removes a link. Both records must lie between first and end.
func recountCopyDay(ctx context.Context, db ingestDB, day, first, end time.Time, links *os.File) (copyDayResult, error) {
	var result copyDayResult
	tx, err := startCopyWork(ctx, db, links != nil)
	if err != nil {
		return result, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	rows, err := tx.Query(ctx, `
		SELECT id, observed_at FROM detections
		WHERE observed_at >= $1 AND observed_at < $2 AND workspace_id IS NULL
		  AND source IN ('firms', 'noaa_nodd') AND product LIKE 'VIIRS\_%'`, day, day.AddDate(0, 0, 1))
	if err != nil {
		return result, err
	}
	var ids []int64
	var times []time.Time
	var id int64
	var at time.Time
	if _, err := pgx.ForEachRow(rows, []any{&id, &at}, func() error {
		ids, times = append(ids, id), append(times, at)
		return nil
	}); err != nil {
		return result, err
	}
	result.records = len(ids)
	graph, err := loadCopyGraph(ctx, tx, ids, times)
	if err != nil {
		return result, err
	}
	added := graph.missingLinks(first, end, &result)
	if links == nil || len(added) == 0 {
		return result, nil
	}
	if err := graph.insertLinks(ctx, tx, added); err != nil {
		return result, err
	}
	var linkedAt time.Time
	if err := tx.QueryRow(ctx, "SELECT now()").Scan(&linkedAt); err != nil {
		return result, err
	}
	// Save the file first. If the commit fails, an undo finds no such row and skips it.
	writer := bufio.NewWriter(links)
	encoder := json.NewEncoder(writer)
	for id, root := range added {
		if err := encoder.Encode(addedCopyLink{id, graph.records[id].observedAt.UTC(), root, graph.records[root].observedAt.UTC(),
			linkedAt.UTC()}); err != nil {
			return result, err
		}
	}
	if err := errors.Join(writer.Flush(), links.Sync()); err != nil {
		return result, fmt.Errorf("save the links file: %w", err)
	}
	return result, tx.Commit(ctx)
}

// missingLinks finds the pairs that the rule adds when every existing pair stays.
func (g copyGraph) missingLinks(first, end time.Time, result *copyDayResult) map[int64]int64 {
	current := g.currentPairs()
	for id, partner := range g.pairs(nil) {
		if current[id] != 0 && current[id] != partner {
			result.otherChoice++
		}
	}
	aliases := make(map[int64]int)
	for _, record := range g.records {
		if record.root != 0 {
			aliases[record.root]++
		}
	}
	edges := make(map[[2]int64]copyEdge)
	for _, edge := range g.edges {
		edges[[2]int64{edge.firms, edge.noaa}] = edge
	}
	inside := func(id int64) bool {
		at := g.records[id].observedAt
		return !at.Before(first) && at.Before(end)
	}
	added, touched := make(map[int64]int64), make(map[int64]bool)
	pairs := g.pairs(current)
	ids := make([]int64, 0, len(pairs))
	for id := range pairs {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		noaa := pairs[id]
		edge, direct := edges[[2]int64{id, noaa}]
		if current[id] != 0 || !direct || !inside(id) || !inside(noaa) {
			continue
		}
		a, b := g.records[id].rootID(), g.records[noaa].rootID()
		if a == b || added[a] == b || added[b] == a {
			continue
		}
		// The record with other links stays first. Otherwise the earliest record is first.
		root, alias := min(a, b), max(a, b)
		if aliases[alias] > 0 {
			root, alias = alias, root
		}
		if aliases[alias] > 0 || touched[a] || touched[b] {
			result.left++
			continue
		}
		added[alias] = root
		touched[a], touched[b] = true, true
		result.pairs++
		if edge.gapSeconds <= oldCopyWindowSeconds {
			result.insideOldWindow++
		}
		if !edge.sameReadings {
			result.differentReadings++
		}
	}
	return added
}

func undoCopies(ctx context.Context, db ingestDB, req recountCopiesRequest, out io.Writer) error {
	file, err := os.Open(req.links)
	if err != nil {
		return fmt.Errorf("open the links file: %w", err)
	}
	defer file.Close()
	var rows []addedCopyLink
	decoder := json.NewDecoder(file)
	for {
		var row addedCopyLink
		if err := decoder.Decode(&row); errors.Is(err, io.EOF) {
			break
		} else if err != nil {
			return fmt.Errorf("read the links file: %w", err)
		}
		rows = append(rows, row)
	}
	var removed int64
	total := len(rows)
	for len(rows) > 0 {
		size := min(200, len(rows))
		batch, err := json.Marshal(rows[:size])
		if err != nil {
			return err
		}
		if err := retryCopyLock(ctx, func() error {
			tx, err := startCopyWork(ctx, db, true)
			if err != nil {
				return err
			}
			defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
			tag, err := tx.Exec(ctx, `
				DELETE FROM detection_links l
				USING jsonb_to_recordset($1::jsonb) AS r (detection_id bigint, observed_at timestamptz, primary_id bigint,
				                                          primary_observed_at timestamptz, linked_at timestamptz)
				WHERE (l.detection_id, l.observed_at) = (r.detection_id, r.observed_at)
				  AND (l.primary_id, l.primary_observed_at, l.linked_at) = (r.primary_id, r.primary_observed_at, r.linked_at)`, batch)
			if err != nil {
				return err
			}
			if err := tx.Commit(ctx); err != nil {
				return err
			}
			removed += tag.RowsAffected()
			return nil
		}); err != nil {
			return fmt.Errorf("undo: %w", err)
		}
		rows = rows[size:]
		if err := pauseCopies(ctx, req.pause); err != nil {
			return err
		}
	}
	fmt.Fprintf(out, "Removed %d of the %d links in the file. The others were already gone or have changed.\n", removed, total)
	return nil
}
