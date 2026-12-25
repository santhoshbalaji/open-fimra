package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestRecountCopiesRequest(t *testing.T) {
	today := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	req, err := parseRecountCopies([]string{"-dry-run"}, today)
	if err != nil || req.first.Format(time.DateOnly) != "2026-11-27" || !req.last.Equal(today) || !req.dryRun {
		t.Fatalf("defaults: %+v, %v", req, err)
	}
	for _, args := range [][]string{
		{}, {"-undo"}, {"-dry-run", "-undo", "-links", "x"}, {"-dry-run", "-from", "2026-11-26"},
		{"-dry-run", "-to", "2026-12-26"}, {"-dry-run", "-from", "2026-12-02", "-to", "2026-12-01"}, {"-dry-run", "extra"},
	} {
		if _, err := parseRecountCopies(args, today); err == nil {
			t.Errorf("accepted %q", args)
		}
	}
}

// storeOldCopies stores records as an older version left them, without a link.
func storeOldCopies(t *testing.T, ctx context.Context, tx pgx.Tx, rows []copyRow) {
	t.Helper()
	for _, row := range rows {
		source := "firms"
		if row.product == copyNOA {
			source = "noaa_nodd"
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO detections (source, product, source_key, satellite, instrument, observed_at, geom, brightness_k, frp_mw)
			VALUES ($1, $2, $1 || ':' || $2 || ':' || $3, 'N21', 'VIIRS', $4, ST_SetSRID(ST_Point($5, 20), 4326), $6, $7)`,
			source, row.product, row.name, copyPass.Add(time.Duration(row.seconds)*time.Second), 80+row.eastM/104_647,
			row.brightness, row.frp); err != nil {
			t.Fatal(err)
		}
	}
}

func linkOldCopies(t *testing.T, ctx context.Context, tx pgx.Tx, alias, primary string) {
	t.Helper()
	tag, err := tx.Exec(ctx, `
		INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
		SELECT a.id, a.observed_at, p.id, p.observed_at, 'same_observation', 0 FROM detections a, detections p
		WHERE a.source_key LIKE '%:' || $1 AND p.source_key LIKE '%:' || $2
		  AND a.observed_at BETWEEN $3::timestamptz - interval '1 hour' AND $3::timestamptz + interval '2 days'
		  AND p.observed_at BETWEEN $3::timestamptz - interval '1 hour' AND $3::timestamptz + interval '2 days'`,
		alias, primary, copyPass)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("link %s to %s: %d, %v", alias, primary, tag.RowsAffected(), err)
	}
}

func TestRecountCopies(t *testing.T) {
	ctx, tx := copyTestTx(t)
	for _, month := range []string{"2022-01-01", "2022-02-01"} {
		if _, err := tx.Exec(ctx, "SELECT ensure_detection_partition($1::date)", month); err != nil {
			t.Fatal(err)
		}
	}
	const day = 86400
	storeOldCopies(t, ctx, tx, []copyRow{
		{"f1", copyNRT, 0, 3783, 300, 1}, {"n1", copyNOA, 0, 3600, 300, 1},
		{"f2", copyNRT, 3000, 3660, 310, 5}, {"n2", copyNOA, 3000, 3600, 330, 9},
		// An existing pair stays, although n4 is a better partner for f3.
		{"f3", copyNRT, 6000, 3660, 310, 5}, {"n3", copyNOA, 6100, 3600, 310, 5}, {"n4", copyNOA, 6000, 3600, 310, 5},
		// The first record of a pair of FIRMS records keeps its place.
		{"n5", copyNOA, 9000, 3600, 310, 5}, {"f5", copyNRT, 9000, 3660, 310, 5}, {"s5", copySP, 9000, 3660, 310, 5},
		// This pair belongs to the second day, and the next one crosses the midnight after it.
		{"f6", copyNRT, 0, day + 3660, 300, 1}, {"n6", copyNOA, 0, day + 3600, 300, 1},
		{"f7", copyNRT, 0, 2*day + 60, 300, 1}, {"n7", copyNOA, 0, 2*day - 60, 300, 1},
		// The day before the first day never changes.
		{"f8", copyNRT, 0, 60, 300, 1}, {"n8", copyNOA, 0, -60, 300, 1},
	})
	linkOldCopies(t, ctx, tx, "n3", "f3")
	linkOldCopies(t, ctx, tx, "s5", "f5")
	stored := func() []string {
		t.Helper()
		rows, err := tx.Query(ctx, `
			SELECT regexp_replace(a.source_key, '^.*:', '') || '>' || regexp_replace(p.source_key, '^.*:', '')
			FROM detection_links l JOIN detections a ON a.id = l.detection_id JOIN detections p ON p.id = l.primary_id
			WHERE l.observed_at BETWEEN $1::timestamptz - interval '1 hour' AND $1::timestamptz + interval '3 days' ORDER BY 1`, copyPass)
		if err != nil {
			t.Fatal(err)
		}
		names, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		return names
	}
	before := stored()
	file := filepath.Join(t.TempDir(), "links.ndjson")
	req := recountCopiesRequest{first: copyPass, last: copyPass.AddDate(0, 0, 1), links: file}
	run := func(req recountCopiesRequest) string {
		t.Helper()
		var out bytes.Buffer
		if err := recountCopies(ctx, tx, req, &out); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}

	dry := req
	dry.dryRun, dry.links = true, ""
	report := run(dry)
	if !strings.Contains(report, "2022-02-01: 11 records, 3 new pairs (2 inside the old two minutes, 1 with different readings), "+
		"1 existing pairs would choose another partner, 0 left alone\n2022-02-02: ") ||
		!strings.Contains(report, "Dry run, nothing changed. All days: 14 records, 4 new pairs") {
		t.Fatalf("dry run: %s", report)
	}
	if got := stored(); !slices.Equal(got, before) {
		t.Fatalf("a dry run changed the links to %q", got)
	}

	// Stop after the first day, then go on.
	one := req
	one.last = copyPass
	run(one)
	afterOne := append(slices.Clone(before), "n1>f1", "n2>f2", "n5>f5")
	slices.Sort(afterOne)
	if got := stored(); !slices.Equal(got, []string{"n1>f1", "n2>f2", "n3>f3", "n5>f5", "s5>f5"}) || !slices.Equal(got, afterOne) {
		t.Fatalf("after one day: %q", got)
	}
	if report := run(req); !strings.Contains(report, "Added. All days: 14 records, 1 new pairs") {
		t.Fatalf("second run: %s", report)
	}
	if report := run(req); !strings.Contains(report, "14 records, 0 new pairs") {
		t.Fatalf("repeated run: %s", report)
	}
	var marked int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM fire_map_publish_days WHERE relation = 'detection_links'
		AND day IN ('2022-02-01', '2022-02-02') AND revision = pg_current_xact_id()`).Scan(&marked); err != nil || marked != 2 {
		t.Fatalf("the publisher got marks for %d days: %v", marked, err)
	}
	lines, err := os.ReadFile(file)
	if err != nil || bytes.Count(lines, []byte("\n")) != 4 {
		t.Fatalf("links file: %s, %v", lines, err)
	}

	// Another process adds a link later. The undo leaves that link and the older ones.
	linkOldCopies(t, ctx, tx, "n8", "f8")
	var out bytes.Buffer
	for _, want := range []string{"Removed 4 of the 4 links", "Removed 0 of the 4 links"} {
		out.Reset()
		if err := undoCopies(ctx, tx, req, &out); err != nil || !strings.Contains(out.String(), want) {
			t.Fatalf("undo: %s, %v", out.String(), err)
		}
	}
	if got := stored(); !slices.Equal(got, []string{"n3>f3", "n8>f8", "s5>f5"}) {
		t.Fatalf("after the undo: %q", got)
	}
}
