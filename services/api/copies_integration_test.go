package main

import (
	"context"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/nodd"
)

// copyRow is a synthetic record. The distance is to the east of one place and
// the time is in seconds after a satellite pass.
type copyRow struct {
	name       string
	product    string
	eastM      float64
	seconds    float64
	brightness float64
	frp        float64
}

const (
	copyNRT = "VIIRS_NOAA21_NRT"
	copySP  = "VIIRS_NOAA21_SP"
	copyNOA = "VIIRS_NOAA21_EFIRE"
)

// The pass crosses a UTC midnight, so records can lie in two months.
var copyPass = time.Date(2022, 2, 1, 0, 0, 0, 0, time.UTC)

func storeCopyBatch(ctx context.Context, tx pgx.Tx, rows []copyRow) (ingestCounts, error) {
	source := firms.Source
	if rows[0].product == copyNOA {
		source = nodd.Source
	}
	var points []firms.Observation
	for _, row := range rows {
		points = append(points, firms.Observation{Latitude: 20, Longitude: 80 + row.eastM/104_647, Satellite: "N21",
			Instrument: "VIIRS", ObservedAt: copyPass.Add(time.Duration(row.seconds * float64(time.Second))),
			Brightness: &row.brightness, FRP: &row.frp, NativeID: row.name})
	}
	return runIngest(ctx, tx, ingestRun{Source: source, Product: rows[0].product},
		func(context.Context) ([]firms.Observation, error) { return points, nil })
}

func storeCopyRow(ctx context.Context, tx pgx.Tx, row copyRow) (ingestCounts, error) {
	return storeCopyBatch(ctx, tx, []copyRow{row})
}

// copyGroups returns the names of the records of each observation.
func copyGroups(t *testing.T, ctx context.Context, tx pgx.Tx) []string {
	t.Helper()
	rows, err := tx.Query(ctx, `
		SELECT string_agg(d.name, ' ' ORDER BY d.name)
		FROM (SELECT d.id, regexp_replace(d.source_key, '^.*:', '') AS name FROM detections d
		      WHERE d.observed_at BETWEEN $1::timestamptz - interval '1 hour' AND $1::timestamptz + interval '1 day'
		        AND d.source <> 'fire_map') d
		LEFT JOIN detection_links l ON l.detection_id = d.id
		GROUP BY COALESCE(l.primary_id, d.id) ORDER BY 1`, copyPass)
	if err != nil {
		t.Fatal(err)
	}
	groups, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	var chained int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM detection_links l JOIN detection_links p
		ON (p.detection_id, p.observed_at) = (l.primary_id, l.primary_observed_at)`).Scan(&chained); err != nil || chained != 0 {
		t.Fatalf("got %d links to a record that has a link: %v", chained, err)
	}
	return groups
}

func copyTestTx(t *testing.T) (context.Context, pgx.Tx) {
	t.Helper()
	ctx, pool := notificationTestDB(t)
	ctx = context.WithValue(ctx, publicIngestKey{}, true)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	return ctx, tx
}

func TestDetectionCopyWindowIsOneSetting(t *testing.T) {
	ctx, tx := copyTestTx(t)
	var seconds int
	if err := tx.QueryRow(ctx, "SELECT EXTRACT(epoch FROM detection_copy_window())::integer").Scan(&seconds); err != nil {
		t.Fatal(err)
	}
	code, err := os.ReadFile("../geo-worker/publication_rows.py")
	if err != nil {
		t.Fatal(err)
	}
	python := regexp.MustCompile(`(?m)^LINK_WINDOW = timedelta\(minutes=(\d+)\)$`).FindSubmatch(code)
	want := int(detectionCopyWindow / time.Second)
	if seconds != want || python == nil || string(python[1]) != fmt.Sprint(want/60) {
		t.Fatalf("the API uses %d seconds, the database %d and the publisher %s minutes", want, seconds, python)
	}

	// The publisher must read again each day that can hold the other record.
	if _, err := storeCopyRow(ctx, tx, copyRow{"late", copyNOA, 0, -240, 300, 1}); err != nil {
		t.Fatal(err)
	}
	var marked bool
	if err := tx.QueryRow(ctx, `SELECT revision = pg_current_xact_id() FROM fire_map_publish_days
		WHERE (day, relation) = ('2022-02-01', 'detections')`).Scan(&marked); err != nil || !marked {
		t.Fatalf("a record four minutes before midnight did not mark the next day: %v", err)
	}
}

func TestDetectionCopies(t *testing.T) {
	for _, test := range []struct {
		name string
		rows []copyRow
		want []string
	}{
		{"times up to four minutes apart", []copyRow{
			{"f1", copyNRT, 0, 121, 300, 1}, {"n1", copyNOA, 0, 0, 300, 1},
			{"f2", copyNRT, 3000, 183, 300, 1}, {"n2", copyNOA, 3000, 0, 300, 1},
			{"f3", copyNRT, 6000, 240, 300, 1}, {"n3", copyNOA, 6000, 0, 300, 1},
			{"f4", copyNRT, 9000, 241, 300, 1}, {"n4", copyNOA, 9000, 0, 300, 1},
			{"f5", copyNRT, 12000, 6060, 300, 1}, {"n5", copyNOA, 12000, 0, 300, 1},
		}, []string{"f1 n1", "f2 n2", "f3 n3", "f4", "f5", "n4", "n5"}},
		{"across midnight", []copyRow{{"f", copyNRT, 0, 60, 300, 1}, {"n", copyNOA, 0, -150, 300, 1}}, []string{"f n"}},
		{"no more than half a pixel", []copyRow{
			{"f1", copyNRT, 0, 0, 300, 1}, {"n1", copyNOA, 180, 0, 300, 1},
			{"f2", copyNRT, 3000, 0, 300, 1}, {"n2", copyNOA, 3200, 0, 300, 1},
		}, []string{"f1 n1", "f2", "n2"}},
		// Both NOAA records are nearest to f1. Before, the one that lost f1 had no
		// partner, although f2 was free and inside the old window of two minutes.
		{"the second choice of a record that loses its partner", []copyRow{
			{"f1", copyNRT, 0, 60, 310, 5}, {"f2", copyNRT, 190, 60, 320, 9},
			{"n1", copyNOA, 10, 0, 330, 20}, {"n2", copyNOA, 80, 0, 340, 30},
		}, []string{"f1 n1", "f2 n2"}},
		{"equal readings before the shortest distance", []copyRow{
			{"f1", copyNRT, 0, 60, 310, 5}, {"n1", copyNOA, 10, 0, 330, 20}, {"n2", copyNOA, 100, 0, 310.05, 5.25},
		}, []string{"f1 n2", "n1"}},
		{"readings just outside the limits are not equal", []copyRow{
			{"f1", copyNRT, 0, 60, 310, 5}, {"n1", copyNOA, 10, 0, 330, 20},
			{"n2", copyNOA, 100, 0, 310.06, 5}, {"n3", copyNOA, 110, 0, 310, 5.3},
		}, []string{"f1 n1", "n2", "n3"}},
		{"near-real-time and standard records stay together", []copyRow{
			{"f1", copyNRT, 0, 60, 310, 5}, {"n1", copyNOA, 10, 0, 330, 20}, {"n2", copyNOA, 100, 0, 312, 6},
			{"s1", copySP, 20, 60, 312, 6},
		}, []string{"f1 n2 s1", "n1"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, tx := copyTestTx(t)
			for _, rows := range [][]copyRow{test.rows, reversed(test.rows)} {
				trial, err := tx.Begin(ctx)
				if err != nil {
					t.Fatal(err)
				}
				for _, row := range rows {
					if counts, err := storeCopyRow(ctx, trial, row); err != nil || counts.Inserted != 1 || counts.Linked > 1 {
						t.Fatalf("store %s: %+v, %v", row.name, counts, err)
					}
				}
				if got := copyGroups(t, ctx, trial); !slices.Equal(got, test.want) {
					t.Fatalf("got %q, want %q", got, test.want)
				}
				if err := trial.Rollback(ctx); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func reversed(rows []copyRow) []copyRow {
	rows = slices.Clone(rows)
	slices.Reverse(rows)
	return rows
}

// Before, two records of one batch could choose the same partner. The one that
// lost was never tried again, although another partner was free.
func TestDetectionCopiesInOneBatch(t *testing.T) {
	ctx, tx := copyTestTx(t)
	rows := []copyRow{
		{"f1", copyNRT, 0, 60, 310, 5}, {"f2", copyNRT, 180, 60, 320, 9},
		{"n1", copyNOA, 10, 0, 330, 20}, {"n2", copyNOA, 80, 0, 340, 30},
	}
	for _, order := range [][2][]copyRow{{rows[:2], rows[2:]}, {rows[2:], rows[:2]}} {
		trial, err := tx.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var counts ingestCounts
		for _, batch := range order {
			if counts, err = storeCopyBatch(ctx, trial, batch); err != nil {
				t.Fatal(err)
			}
		}
		if got := copyGroups(t, ctx, trial); !slices.Equal(got, []string{"f1 n1", "f2 n2"}) || counts.Linked != 2 {
			t.Fatalf("got %q with %+v", got, counts)
		}
		if err := trial.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDetectionCopiesDoNotDependOnArrival(t *testing.T) {
	ctx, tx := copyTestTx(t)
	// Each record has more than one possible partner. n2 and n3 differ only in name.
	rows := []copyRow{
		{"f1", copyNRT, 0, 60, 310, 5}, {"f2", copyNRT, 150, 60, 320, 9},
		{"n1", copyNOA, 60, 0, 330, 20}, {"n2", copyNOA, 200, 0, 320, 9}, {"n3", copyNOA, 200, 0, 320, 9},
	}
	want := []string{"f1 n1", "f2 n2", "n3"}
	orders := 0
	// Orders that begin with the same records share the work for them.
	var visit func(pgx.Tx, int, string)
	visit = func(tx pgx.Tx, at int, names string) {
		if at == len(rows) {
			orders++
			if got := copyGroups(t, ctx, tx); !slices.Equal(got, want) {
				t.Fatalf("arrival%s: got %q, want %q", names, got, want)
			}
			return
		}
		for i := at; i < len(rows); i++ {
			rows[at], rows[i] = rows[i], rows[at]
			trial, err := tx.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := storeCopyRow(ctx, trial, rows[at]); err != nil {
				t.Fatal(err)
			}
			visit(trial, at+1, names+" "+rows[at].name)
			if err := trial.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			rows[at], rows[i] = rows[i], rows[at]
		}
	}
	visit(tx, 0, "")
	if orders != 120 {
		t.Fatalf("tried %d orders", orders)
	}

	for _, row := range rows {
		if _, err := storeCopyRow(ctx, tx, row); err != nil {
			t.Fatal(err)
		}
	}
	list, err := tx.Query(ctx, `SELECT regexp_replace(noaa_source_key, '^.*:', '') || ' ' || regexp_replace(firms_source_key, '^.*:', '')
		FROM detection_copy_pairs WHERE NOT same_readings AND noaa_observed_at = $1`, copyPass)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := pgx.CollectRows(list, pgx.RowTo[string]); err != nil || strings.Join(got, ",") != "n1 f1" {
		t.Fatalf("pairs with different readings: got %q, %v", got, err)
	}
}

// An agency matches only records without a link. A record that loses its
// partner needs a match of its own, and a receipt follows its record.
func TestDetectionCopyMovesInAnAgency(t *testing.T) {
	ctx, pool := notificationTestDB(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	store := func(row copyRow) {
		t.Helper()
		if _, err := storeCopyRow(ctx, tx, row); err != nil {
			t.Fatal(err)
		}
	}
	store(copyRow{"f", copyNRT, 0, 60, 310, 5})
	store(copyRow{"n1", copyNOA, 100, 0, 330, 20})
	if _, err := tx.Exec(ctx, `
		WITH receipt AS (
			INSERT INTO detections (source, product, source_key, observed_at, geom, satellite, instrument)
			SELECT 'fire_map', product, source_key, observed_at, geom, satellite, instrument
			FROM detections WHERE source_key LIKE '%:n1' AND observed_at = $1
			RETURNING id, observed_at
		)
		INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
		SELECT r.id, r.observed_at, f.id, f.observed_at, 'same_observation', 0
		FROM receipt r, detections f WHERE f.source_key LIKE '%:f' AND f.observed_at = $1 + interval '1 minute'`, copyPass); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "DELETE FROM detection_match_runs"); err != nil {
		t.Fatal(err)
	}
	store(copyRow{"n2", copyNOA, 10, 0, 330, 20})
	var queued, receiptAtN1 bool
	err = tx.QueryRow(ctx, `
		SELECT EXISTS (SELECT FROM detection_match_runs WHERE ingest_run_id = n.ingest_run_id),
		       EXISTS (SELECT FROM detection_links l JOIN detections r ON r.id = l.detection_id
		               WHERE r.source = 'fire_map' AND l.primary_id = n.id)
		FROM detections n WHERE n.source = 'noaa_nodd' AND n.source_key LIKE '%:n1' AND n.observed_at = $1`,
		copyPass).Scan(&queued, &receiptAtN1)
	if err != nil || !queued || !receiptAtN1 {
		t.Fatalf("a record lost its partner: queued %t, receipt moved %t: %v", queued, receiptAtN1, err)
	}
	if got := copyGroups(t, ctx, tx); !slices.Equal(got, []string{"f n2", "n1"}) {
		t.Fatalf("got %q", got)
	}
}
