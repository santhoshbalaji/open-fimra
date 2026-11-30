package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/riverqueue/river"
)

func TestPublicProfileIntegration(t *testing.T) {
	if os.Getenv("FIMRA_PUBLIC_INTEGRATION") != "1" {
		t.Skip("Run make public-profile-test-integration with the database stack running.")
	}
	t.Setenv("FIMRA_PROFILE", "public")
	t.Setenv("FIMRA_INGEST_BOUNDS", "66,5,100,39")
	t.Setenv("FIMRA_PUBLISH_DIR", "")
	t.Setenv("FIMRA_FIRMS_MAP_KEY", "")
	t.Setenv("FIMRA_NOAA_NODD_ENABLED", "false")
	t.Setenv("FIMRA_CDSE_ENABLED", "false")
	t.Setenv("FIMRA_LSASAF_ENABLED", "false")
	for _, name := range []string{"ISSUER", "DISCOVERY_URL", "AUDIENCE", "EXTRA_ISSUERS"} {
		t.Setenv("FIMRA_OIDC_"+name, "")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cfg := loadConfig()
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.httpAddr = listener.Addr().String()
	listener.Close()

	t.Run("boots without OIDC", func(t *testing.T) {
		runCtx, stop := context.WithCancel(ctx)
		stopped := make(chan struct{})
		var runErr error
		go func() {
			defer close(stopped)
			runErr = run(runCtx, cfg, logger)
		}()
		defer func() {
			stop()
			<-stopped
			if runErr != nil {
				t.Errorf("public runtime: %v", runErr)
			}
		}()

		client := &http.Client{Timeout: time.Second}
		base := "http://" + cfg.httpAddr
		for {
			res, err := client.Get(base + "/readyz")
			if err == nil {
				res.Body.Close()
				if res.StatusCode == http.StatusOK {
					break
				}
			}
			select {
			case <-stopped:
				t.Fatalf("runtime stopped before it was ready: %v", runErr)
			case <-ctx.Done():
				t.Fatal("public runtime did not become ready")
			case <-time.After(50 * time.Millisecond):
			}
		}
		for _, url := range []string{
			"/api/v1/me", "/api/v1/setup", "/api/v1/workspaces/demo",
			"/api/v1/workspaces/demo/alerts", "/api/v1/workspaces/demo/forms",
			"/api/v1/workspaces/demo/exports", "/api/v1/notifications", "/ogc/workspaces/demo/",
		} {
			res, err := client.Get(base + url)
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusNotFound {
				t.Errorf("%s = %d, want 404", url, res.StatusCode)
			}
		}
	})

	pool, err := openPool(ctx, cfg.databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	keys := newFIRMSKeys(pool, nil, testMapKey, roundTripper(func(req *http.Request) (*http.Response, error) {
		if !strings.Contains(req.URL.Path, "/66,5,100,39/") {
			return nil, fmt.Errorf("FIRMS did not receive the configured bounds")
		}
		at := time.Now().UTC().Truncate(time.Minute)
		csv := "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,confidence,frp,daynight\n" +
			fmt.Sprintf("20,80,300,0.4,0.4,%s,%s,N21,n,3,D\n", at.Format(time.DateOnly), at.Format("1504")) +
			fmt.Sprintf("50,80,300,0.4,0.4,%s,%s,N21,n,3,D\n", at.Format(time.DateOnly), at.Format("1504"))
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(csv))}, nil
	}))
	keys.environmentOnly = true
	keys.pollSettings.products = []string{"VIIRS_NOAA21_NRT"}
	jobs, err := newProfileJobClient(pool, logger, keys, nil, pushSettings{}, publicProfile)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range []river.JobArgs{ingestMatchArgs{}, rematchArgs{}, notificationArgs{}, feedHealthArgs{}} {
		if _, err := jobs.Insert(ctx, args, nil); !errors.As(err, new(*river.UnknownJobKindError)) {
			t.Fatalf("public job registration accepted %s: %v", args.Kind(), err)
		}
	}

	// A workspace added after the startup check must still receive no matches.
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (slug, name, boundary)
		VALUES ('synthetic', 'Synthetic workspace', ST_Multi(ST_MakeEnvelope(79, 19, 81, 21, 4326)))`); err != nil {
		t.Fatal(err)
	}
	t.Run("ingests without matching", func(t *testing.T) {
		events, unsubscribe := jobs.Subscribe(river.EventKindJobCompleted, river.EventKindJobFailed)
		defer unsubscribe()
		if _, err := jobs.Insert(ctx, firmsPollArgs{}, &river.InsertOpts{Queue: "firms", MaxAttempts: 1}); err != nil {
			t.Fatal(err)
		}
		if err := jobs.Start(ctx); err != nil {
			t.Fatal(err)
		}
		defer func() {
			stopCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			if err := jobs.Stop(stopCtx); err != nil {
				t.Error(err)
			}
		}()
		for {
			select {
			case <-ctx.Done():
				t.Fatal("public FIRMS worker did not finish ingest")
			case event, ok := <-events:
				if !ok {
					t.Fatal("public job event stream closed")
				}
				if event.Job.Kind != (firmsPollArgs{}).Kind() {
					continue
				}
				if event.Kind == river.EventKindJobFailed {
					t.Fatalf("public FIRMS job failed: %v", event.Job.Errors)
				}
				var total, matches, queued, health int
				err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM detections WHERE workspace_id IS NULL),
				    (SELECT count(*) FROM detection_matches), (SELECT count(*) FROM detection_match_runs),
				    (SELECT count(*) FROM installation_feed_health WHERE source = 'firms' AND last_success_at IS NOT NULL)`).
					Scan(&total, &matches, &queued, &health)
				if err != nil || total > 1 || matches != 0 || queued != 0 {
					t.Fatalf("public ingest detections=%d, matches=%d, pending matches=%d (%v)", total, matches, queued, err)
				}
				if total == 1 && health == 1 {
					return
				}
			}
		}
	})

	if err := run(ctx, cfg, logger); err == nil || !strings.Contains(err.Error(), "no agency workspaces") {
		t.Fatalf("public startup should reject a database with workspaces: %v", err)
	}

	t.Run("runs the installation backfill in public profile", func(t *testing.T) {
		if _, err := pool.Exec(ctx, "DELETE FROM workspaces WHERE slug = 'synthetic'"); err != nil {
			t.Fatal(err)
		}
		testInstallationBackfill(t, cfg, pool)
	})
}
