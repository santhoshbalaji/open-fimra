package main

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/riverqueue/river"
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
