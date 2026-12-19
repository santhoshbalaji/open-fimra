package main

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"io"
	"slices"
)

func TestAbandonedPollRunAgeExceedsPollTimeouts(t *testing.T) {
	timeouts := map[string]time.Duration{
		"firms":     (&firmsPollWorker{}).Timeout(nil),
		"noaa_nodd": (&noddPollWorker{}).Timeout(nil),
		"cdse":      (&cdsePollWorker{}).Timeout(nil),
		"lsasaf":    (&lsasafPollWorker{}).Timeout(nil),
		"public":    (&publicFeedWorker{}).Timeout(nil),
	}
	for name, timeout := range timeouts {
		// A run is closed only after its worker's context has been cancelled.
		if timeout >= abandonedPollRunAfter {
			t.Errorf("%s poll timeout %v is not below the abandoned run age %v", name, timeout, abandonedPollRunAfter)
		}
	}
	if timeout := (&feedHealthWorker{}).Timeout(nil); timeout >= feedCheckInterval {
		t.Errorf("feed health timeout %v lets checks overlap at interval %v", timeout, feedCheckInterval)
	}
	if stuckJobRescueAfter < river.JobTimeoutDefault {
		t.Errorf("River refuses a rescue window %v below the default job timeout %v", stuckJobRescueAfter, river.JobTimeoutDefault)
	}
}

func TestRiverLoggerKeepsWarnings(t *testing.T) {
	var out bytes.Buffer
	logger := slog.New(minLevelHandler{Handler: slog.NewTextHandler(&out, nil), min: slog.LevelWarn}).With("component", "river")
	logger.Info("producer: Producer job counts")
	logger.Warn("leadership.Elector: stepping down")
	logger.WithGroup("queue").Error("producer: Error fetching jobs")
	got := out.String()
	if strings.Contains(got, "Producer job counts") {
		t.Errorf("info record was logged: %s", got)
	}
	for _, want := range []string{"stepping down", "Error fetching jobs", "component=river"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in %s", want, got)
		}
	}
	if (minLevelHandler{Handler: slog.NewTextHandler(&out, nil), min: slog.LevelWarn}).Enabled(context.Background(), slog.LevelInfo) {
		t.Error("info is enabled")
	}
}

func configurePollingTest(t *testing.T) {
	t.Helper()
	t.Setenv("FIMRA_INGEST_BOUNDS", "")
	t.Setenv("FIMRA_FIRMS_POLL_ENABLED", "true")
	t.Setenv("FIMRA_FIRMS_POLL_INTERVAL", "19m")
	t.Setenv("FIMRA_FIRMS_POLL_PRODUCTS", "")
	t.Setenv("FIMRA_FIRMS_BACKFILL_BUDGET", "")
	t.Setenv("FIMRA_NOAA_NODD_ENABLED", "true")
	t.Setenv("FIMRA_NOAA_NODD_POLL_INTERVAL", "7m")
	t.Setenv("FIMRA_NOAA_NODD_POLL_WINDOWS", "")
	t.Setenv("FIMRA_NOAA_NODD_POLL_IDLE_INTERVAL", "")
	t.Setenv("FIMRA_NOAA_NODD_SATELLITES", "")
	t.Setenv("FIMRA_CDSE_ENABLED", "true")
	t.Setenv("FIMRA_CDSE_POLL_INTERVAL", "11m")
	t.Setenv("FIMRA_CDSE_POLL_WINDOWS", "")
	t.Setenv("FIMRA_CDSE_POLL_IDLE_INTERVAL", "")
	t.Setenv("FIMRA_CDSE_S3_ACCESS_KEY", "test")
	t.Setenv("FIMRA_CDSE_S3_SECRET_KEY", "test")
	t.Setenv("FIMRA_CDSE_S3_ACCESS_KEY_FILE", "")
	t.Setenv("FIMRA_CDSE_S3_SECRET_KEY_FILE", "")
	t.Setenv("FIMRA_LSASAF_ENABLED", "true")
	t.Setenv("FIMRA_LSASAF_POLL_INTERVAL", "13m")
	t.Setenv("FIMRA_LSASAF_POLL_MINUTES", "")
	t.Setenv("FIMRA_LSASAF_USERNAME", "test")
	t.Setenv("FIMRA_LSASAF_PASSWORD", "test")
	t.Setenv("FIMRA_LSASAF_PASSWORD_FILE", "")
	t.Setenv("FIMRA_LSASAF_PERSISTENCE_HITS", "")
	t.Setenv("FIMRA_LSASAF_PERSISTENCE_SCANS", "")
	t.Setenv("FIMRA_PUBLIC_FEED_BASE_URL", "https://example.test/published")
	t.Setenv("FIMRA_PUBLIC_FEED_POLL_INTERVAL", "17m")
	t.Setenv("FIMRA_PUBLIC_FEED_STALE_AFTER", "")
}

func TestPeriodicJobOptions(t *testing.T) {
	configurePollingTest(t)
	settings, err := readFIRMSPollSettings()
	if err != nil {
		t.Fatal(err)
	}
	keys := newFIRMSKeys(nil, nil, "", nil)
	keys.pollSettings = settings
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	_, periodic, err := profileJobConfig(nil, logger, keys, nil, pushSettings{}, agencyProfile)
	if err != nil {
		t.Fatal(err)
	}

	type options struct {
		interval time.Duration
		queue    string
		byQueue  bool
	}
	want := map[string]options{
		(heartbeatArgs{}).Kind():         {5 * time.Minute, "heartbeat", false},
		(ingestMatchArgs{}).Kind():       {time.Minute, "ingest_match", false},
		(feedHealthArgs{}).Kind():        {feedCheckInterval, "feed_health", false},
		(notificationArgs{}).Kind():      {notificationInterval, notificationQueue, false},
		(invitationCleanupArgs{}).Kind(): {time.Hour, invitationCleanup, false},
		(publicFeedArgs{}).Kind():        {17 * time.Minute, "agency_public_feed", true},
		(firmsPollArgs{}).Kind():         {19 * time.Minute, "firms", false},
		(noddPollArgs{}).Kind():          {7 * time.Minute, "noaa_nodd", true},
		(cdsePollArgs{}).Kind():          {11 * time.Minute, "cdse", true},
		(lsasafPollArgs{}).Kind():        {13 * time.Minute, "lsasaf", true},
	}
	states := append(rivertype.UniqueOptsByStateDefault(), rivertype.JobStateCancelled, rivertype.JobStateDiscarded)
	for _, job := range periodic {
		args, opts := job.constructor()
		kind := args.Kind()
		expected, ok := want[kind]
		if !ok {
			t.Fatalf("unexpected periodic job %s", kind)
		}
		delete(want, kind)
		if !job.runOnStart {
			t.Errorf("%s flat schedule does not run on start", kind)
		}
		interval := job.schedule.Next(time.Time{}).Sub(time.Time{})
		if interval != expected.interval || opts.UniqueOpts.ByPeriod != interval {
			t.Errorf("%s schedule=%s, ByPeriod=%s, want both %s", kind, interval, opts.UniqueOpts.ByPeriod, expected.interval)
		}
		if opts.Queue != expected.queue || opts.UniqueOpts.ByQueue != expected.byQueue {
			t.Errorf("%s queue=%q, ByQueue=%v, want %q and %v", kind, opts.Queue, opts.UniqueOpts.ByQueue, expected.queue, expected.byQueue)
		}
		for _, state := range states {
			if !slices.Contains(opts.UniqueOpts.ByState, state) {
				t.Errorf("%s does not keep its interval claimed in state %s", kind, state)
			}
		}
	}
	if len(want) != 0 {
		t.Errorf("missing periodic jobs: %v", want)
	}
}

func TestFIRMSDisabledJobRegistration(t *testing.T) {
	configurePollingTest(t)
	t.Setenv("FIMRA_FIRMS_POLL_ENABLED", "false")
	settings, err := readFIRMSPollSettings()
	if err != nil {
		t.Fatal(err)
	}
	keys := newFIRMSKeys(nil, nil, "test", nil)
	keys.pollSettings = settings
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	for _, profile := range []string{agencyProfile, publicProfile} {
		t.Run(profile, func(t *testing.T) {
			cfg, periodic, err := profileJobConfig(nil, logger, keys, nil, pushSettings{}, profile)
			if err != nil {
				t.Fatal(err)
			}
			for _, queue := range []string{"firms", backfillQueue, installationBackfillQueue} {
				if _, exists := cfg.Queues[queue]; exists {
					t.Errorf("disabled FIRMS queue %q is registered", queue)
				}
			}
			for _, job := range periodic {
				args, _ := job.constructor()
				if args.Kind() == (firmsPollArgs{}).Kind() {
					t.Error("disabled FIRMS poll is scheduled")
				}
			}
			// River rejects duplicate worker registrations.
			for _, err := range []error{
				river.AddWorkerSafely(cfg.Workers, &firmsPollWorker{}),
				river.AddWorkerSafely(cfg.Workers, &firmsBackfillWorker{}),
				river.AddWorkerSafely(cfg.Workers, &installationBackfillWorker{}),
			} {
				if err != nil {
					t.Error(err)
				}
			}
		})
	}
}
