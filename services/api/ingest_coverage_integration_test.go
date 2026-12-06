package main

import (
	"bytes"
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

func TestIngestCoverageIntegration(t *testing.T) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		t.Skip("Run make api-test-integration with a migrated database.")
	}
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, loadConfig().databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	t.Setenv("FIMRA_INGEST_BOUNDS", "")

	t.Run("invalidation and bounds override", func(t *testing.T) {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(context.Background())
		exec := func(sql string) { execIngestCoverageTestSQL(t, ctx, tx, sql) }
		exec(`UPDATE workspaces SET settings = settings || '{"matchingEnabled":false}'`)
		exec(`DELETE FROM ingest_coverage_cache`)

		var wantWrites int64
		check := func(rebuild bool, bounds []float64) {
			t.Helper()
			got, err := loadIngestCoverage(ctx, tx)
			if err != nil {
				t.Fatal(err)
			}
			want, err := uncachedIngestCoverage(ctx, tx, bounds)
			if err != nil {
				t.Fatal(err)
			}
			if got.box != want.box || !bytes.Equal(got.shape, want.shape) {
				t.Fatalf("coverage differs from uncached result, got bounds %+v, want %+v", got.box, want.box)
			}
			if rebuild {
				wantWrites++
			}
			if writes, err := ingestCoverageWrites(ctx, tx); err != nil || writes != wantWrites {
				t.Fatalf("cache writes = %d, want %d (%v)", writes, wantWrites, err)
			}
		}

		check(true, nil) // Empty coverage is also cached.
		check(false, nil)
		exec(`INSERT INTO workspaces (slug, name, boundary) VALUES
			('coverage-test', 'Synthetic coverage', ST_Multi(ST_MakeEnvelope(-145, 10, -144, 11, 4326)))`)
		check(true, nil)
		check(false, nil)
		exec(`UPDATE workspaces SET name = 'Synthetic renamed coverage', settings = settings || '{"unrelated":true}'
			WHERE slug = 'coverage-test'`)
		check(false, nil)
		exec(`UPDATE workspaces SET boundary = ST_Translate(boundary, 0.5, 0) WHERE slug = 'coverage-test'`)
		check(true, nil)
		exec(`UPDATE workspaces SET settings = settings || '{"areaMarginMetres":1400}' WHERE slug = 'coverage-test'`)
		check(true, nil)
		exec(`UPDATE workspaces SET settings = settings || '{"matchingEnabled":false}' WHERE slug = 'coverage-test'`)
		check(true, nil)
		exec(`UPDATE workspaces SET settings = settings || '{"areaMarginMetres":2500}' WHERE slug = 'coverage-test'`)
		check(false, nil)
		exec(`UPDATE workspaces SET settings = settings - 'matchingEnabled' WHERE slug = 'coverage-test'`)
		check(true, nil)
		exec(`UPDATE workspaces SET boundary = NULL WHERE slug = 'coverage-test'`)
		check(true, nil)
		exec(`UPDATE workspaces SET boundary = ST_Multi(ST_MakeEnvelope(-145, 10, -144, 11, 4326)),
			settings = settings || '{"areaMarginMetres":"invalid"}' WHERE slug = 'coverage-test'`)
		// Explicit bounds work even while the workspace cache is stale and cannot be rebuilt.
		t.Setenv("FIMRA_INGEST_BOUNDS", "-152,7,-150,9")
		check(false, []float64{-152, 7, -150, 9})
		t.Setenv("FIMRA_INGEST_BOUNDS", "-151,6,-149,8")
		check(false, []float64{-151, 6, -149, 8})
		t.Setenv("FIMRA_INGEST_BOUNDS", "-149,6,-151,8")
		if _, err := loadIngestCoverage(ctx, tx); err == nil {
			t.Fatal("accepted an inverted configured box")
		}
		t.Setenv("FIMRA_INGEST_BOUNDS", "")
		exec(`UPDATE workspaces SET settings = settings - 'areaMarginMetres' WHERE slug = 'coverage-test'`)
		check(true, nil)
		exec(`DELETE FROM workspaces WHERE slug = 'coverage-test'`)
		check(true, nil)
	})

	t.Run("complex boundaries and margins", func(t *testing.T) {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(context.Background())
		execIngestCoverageTestSQL(t, ctx, tx, `UPDATE workspaces SET settings = settings || '{"matchingEnabled":false}'`)
		// Include a nested pair and disjoint polygons across latitudes, varying
		// their detail and buffer distances.
		for _, fixture := range []struct {
			slug                     string
			lon, lat, radius, margin float64
			vertices                 int
		}{
			{"coverage-complex-a", -143.5, 10.75, 0.60, 0, 2100},
			{"coverage-complex-b", -143.5, 10.75, 0.22, 1100, 2400},
			{"coverage-complex-c", -145.25, 13.25, 0.40, 6500, 3100},
			{"coverage-complex-d", -150.50, -12.4, 0.32, 275, 3900},
		} {
			insertCoverageBoundary(t, ctx, tx, fixture.slug, fixture.lon, fixture.lat, fixture.radius, fixture.margin, fixture.vertices)
		}
		got, err := loadIngestCoverage(ctx, tx)
		if err != nil {
			t.Fatal(err)
		}
		want, err := uncachedIngestCoverage(ctx, tx, nil)
		if err != nil {
			t.Fatal(err)
		}
		if got.box != want.box || !bytes.Equal(got.shape, want.shape) {
			t.Fatalf("coverage differs from uncached result, got bounds %+v, want %+v", got.box, want.box)
		}
		var uncovered []string
		err = tx.QueryRow(ctx, `
			SELECT ARRAY(SELECT slug FROM workspaces WHERE workspace_matching_enabled(settings)
			    AND NOT ST_Covers(ST_GeomFromEWKB($1), CASE WHEN (settings->>'areaMarginMetres')::float8 > 0
			        THEN ST_Buffer(boundary::geography, (settings->>'areaMarginMetres')::float8)::geometry
			        ELSE boundary END))
		`, got.shape).Scan(&uncovered)
		if err != nil || len(uncovered) != 0 {
			t.Fatalf("workspaces outside coverage: %v (%v)", uncovered, err)
		}
	})

	t.Run("concurrent pollers", func(t *testing.T) {
		const slug = "coverage-concurrent"
		insertCoverageBoundary(t, ctx, pool, slug, -148.4, 11.2, 0.28, 1000, 3400)
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			execIngestCoverageTestSQL(t, cleanup, pool, `DELETE FROM workspaces WHERE slug = $1`, slug)
		})
		blocker, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer blocker.Rollback(context.Background())
		execIngestCoverageTestSQL(t, ctx, blocker, `SELECT pg_advisory_xact_lock(hashtext('open-fimra:ingest-coverage'))`)

		type result struct {
			coverage ingestCoverage
			writes   int64
			err      error
		}
		results := make(chan result, 2)
		var pids []int32
		for range cap(results) {
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			pids = append(pids, int32(tx.Conn().PgConn().PID()))
			go func() {
				defer tx.Rollback(context.Background())
				coverage, err := loadIngestCoverage(ctx, tx)
				if err != nil {
					results <- result{err: err}
					return
				}
				writes, err := ingestCoverageWrites(ctx, tx)
				if err == nil {
					err = tx.Commit(ctx)
				}
				results <- result{coverage, writes, err}
			}()
		}
		waitCtx, cancel := context.WithTimeout(ctx, time.Minute)
		defer cancel()
		for {
			var waiting int
			if err := pool.QueryRow(waitCtx, `SELECT count(*) FROM pg_locks
				WHERE locktype = 'advisory' AND NOT granted AND pid = ANY($1)`, pids).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
			if waiting == len(pids) {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		// Commit another workspace edit before releasing the waiting pollers.
		execIngestCoverageTestSQL(t, ctx, blocker, `UPDATE workspaces SET boundary = ST_Translate(boundary, 0.5, 0) WHERE slug = $1`, slug)
		if err := blocker.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		first, second := <-results, <-results
		if first.err != nil || second.err != nil || first.writes+second.writes != 1 {
			t.Fatalf("concurrent cache writes = %d + %d, want 1 total (%v, %v)", first.writes, second.writes, first.err, second.err)
		}
		want, err := uncachedIngestCoverage(ctx, pool, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, got := range []ingestCoverage{first.coverage, second.coverage} {
			if got.box != want.box || !bytes.Equal(got.shape, want.shape) {
				t.Fatalf("poller missed the committed workspace edit, got bounds %+v, want %+v", got.box, want.box)
			}
		}
	})
}

func ingestCoverageWrites(ctx context.Context, db rowQuerier) (int64, error) {
	var writes int64
	err := db.QueryRow(ctx, `SELECT pg_stat_get_xact_tuples_inserted('ingest_coverage_cache'::regclass)
		+ pg_stat_get_xact_tuples_updated('ingest_coverage_cache'::regclass)`).Scan(&writes)
	return writes, err
}

func execIngestCoverageTestSQL(t testing.TB, ctx context.Context, db ingestDB, sql string, args ...any) {
	t.Helper()
	if _, err := db.Exec(ctx, sql, args...); err != nil {
		t.Fatal(err)
	}
}

func insertCoverageBoundary(t testing.TB, ctx context.Context, db ingestDB, slug string, lon, lat, radius, margin float64, vertices int) {
	t.Helper()
	// Build a closed ring with fine and coarse variations in its radius.
	execIngestCoverageTestSQL(t, ctx, db, `
		WITH perimeter AS (
		    SELECT ST_MakeLine(ST_MakePoint($2 + r * cos(a), $3 + r * sin(a)) ORDER BY n) AS ring
		    FROM generate_series(0, $6::int - 1) AS n
		    CROSS JOIN LATERAL (SELECT 2 * pi() * n / $6 AS a) AS angle
		    CROSS JOIN LATERAL (SELECT $4 * (1 + 0.12 * sin(39 * a) + 0.015 * cos(271 * a)) AS r) AS radius
		)
		INSERT INTO workspaces (slug, name, boundary, settings)
		SELECT $1, 'Synthetic coverage', ST_Multi(ST_SetSRID(ST_MakePolygon(ST_AddPoint(ring, ST_StartPoint(ring))), 4326)),
		       jsonb_build_object('areaMarginMetres', $5::float8) FROM perimeter
	`, slug, lon, lat, radius, margin, vertices)
}

// This is the previous coverage query, kept as a reference for equality and timing.
func uncachedIngestCoverage(ctx context.Context, db rowQuerier, bounds []float64) (ingestCoverage, error) {
	var coverage ingestCoverage
	var west, south, east, north *float64
	err := db.QueryRow(ctx, `
		WITH area AS (
			SELECT CASE WHEN $1::float8[] IS NOT NULL
				THEN ST_MakeEnvelope(($1)[1], ($1)[2], ($1)[3], ($1)[4], 4326)
				ELSE (SELECT ST_Union(
				          CASE WHEN COALESCE((settings->>'areaMarginMetres')::float8, 0) > 0
				               THEN ST_Buffer(boundary::geography, (settings->>'areaMarginMetres')::float8)::geometry
				               ELSE boundary END) FROM workspaces
				      WHERE NOT ST_IsEmpty(boundary) AND workspace_matching_enabled(settings))
			END AS geom
		)
		SELECT ST_AsEWKB(ST_Normalize(geom)), ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom) FROM area
	`, bounds).Scan(&coverage.shape, &west, &south, &east, &north)
	if err == nil && west != nil {
		coverage.box = firms.Bounds{West: *west, South: *south, East: *east, North: *north}
	}
	return coverage, err
}

// Run against a migrated test database with FIMRA_API_INTEGRATION=1.
func BenchmarkIngestCoverage(b *testing.B) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		b.Skip("needs a migrated integration test database")
	}
	b.Setenv("FIMRA_INGEST_BOUNDS", "")
	ctx := b.Context()
	conn, err := pgx.Connect(ctx, loadConfig().databaseURL)
	if err != nil {
		b.Fatal(err)
	}
	defer conn.Close(context.Background())
	tx, err := conn.Begin(ctx)
	if err != nil {
		b.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	execIngestCoverageTestSQL(b, ctx, tx, `UPDATE workspaces SET settings = settings || '{"matchingEnabled":false}'`)
	insertCoverageBoundary(b, ctx, tx, "coverage-benchmark", -143.5, 10.75, 0.60, 1000, 32000)

	b.Run("previous-query", func(b *testing.B) {
		for b.Loop() {
			if _, err := uncachedIngestCoverage(ctx, tx, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("refresh", func(b *testing.B) {
		for b.Loop() {
			b.StopTimer()
			execIngestCoverageTestSQL(b, ctx, tx, `UPDATE ingest_coverage_cache SET revisions = ARRAY[-1::bigint]`)
			b.StartTimer()
			if _, err := loadIngestCoverage(ctx, tx); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("cache-hit", func(b *testing.B) {
		for b.Loop() {
			if _, err := loadIngestCoverage(ctx, tx); err != nil {
				b.Fatal(err)
			}
		}
	})
}
