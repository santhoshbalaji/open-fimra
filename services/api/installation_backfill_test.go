package main

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

func archiveTestDay(day string) time.Time {
	at, err := time.Parse(time.DateOnly, day)
	if err != nil {
		panic(err)
	}
	return at
}

func TestArchiveWindows(t *testing.T) {
	first, last := archiveTestDay("2024-02-01"), archiveTestDay("2024-03-01")
	available := func(_ context.Context, product string) (time.Time, time.Time, error) {
		switch product {
		case "VIIRS_NOAA20_SP":
			return archiveTestDay("2024-02-05"), archiveTestDay("2024-02-11"), nil
		case "VIIRS_NOAA20_NRT":
			return archiveTestDay("2024-02-13"), last, nil
		case "VIIRS_NOAA21_SP":
			return time.Time{}, time.Time{}, firms.ErrUnavailable
		case "VIIRS_NOAA21_NRT":
			return archiveTestDay("2024-02-26"), last, nil
		}
		return time.Time{}, time.Time{}, errors.New("unexpected availability request")
	}
	windows, err := archiveWindows(t.Context(), []string{"VIIRS_NOAA20_SP", "VIIRS_NOAA21_SP"}, first, last, last, available)
	want := []archiveWindow{
		{"VIIRS_NOAA20_SP", archiveTestDay("2024-02-05"), archiveTestDay("2024-02-11")},
		{"VIIRS_NOAA20_NRT", archiveTestDay("2024-02-13"), archiveTestDay("2024-02-28")},
		{"VIIRS_NOAA21_NRT", archiveTestDay("2024-02-26"), archiveTestDay("2024-02-28")},
	}
	if err != nil || !reflect.DeepEqual(windows, want) {
		t.Fatalf("archive windows = %v (%v), want %v", windows, err, want)
	}
	chunks := firms.PlanChunks(windows[0].first, windows[0].last, firms.MaxDayRange, nil)
	if !reflect.DeepEqual(chunks, []firms.Chunk{
		{Start: archiveTestDay("2024-02-05"), Days: 5},
		{Start: archiveTestDay("2024-02-10"), Days: 2},
	}) {
		t.Fatalf("unexpected chunks: %v", chunks)
	}
}

func TestInstallationBackfillRequest(t *testing.T) {
	t.Setenv("FIMRA_FIRMS_BACKFILL_PRODUCTS", "")
	today := archiveTestDay("2024-03-01")
	req, err := parseArchiveRequest(nil, today)
	if err != nil || req.From != "2024-02-01" || req.To != "2024-03-01" ||
		!reflect.DeepEqual(req.Products, []string{"MODIS_SP", "VIIRS_NOAA20_SP", "VIIRS_NOAA21_SP"}) {
		t.Fatalf("unexpected request: %+v (%v)", req, err)
	}
	for _, flags := range [][]string{
		{"--products", "VIIRS_NOAA20_NRT"},
		{"--to", "2024-03-02"},
		{"--from", "2024-02-30"},
		{"--to", "2024-01-31"},
	} {
		if _, err := parseArchiveRequest(flags, today); err == nil {
			t.Fatalf("accepted invalid flags %v", flags)
		}
	}
}

func TestInstallationBackfillBudget(t *testing.T) {
	t.Setenv("FIMRA_FIRMS_BACKFILL_BUDGET", "")
	budget, err := installationBackfillBudget()
	if err != nil || budget != 1500 {
		t.Fatalf("default budget = %d (%v)", budget, err)
	}
	var waited time.Duration
	w := installationBackfillWorker{budget: budget, wait: func(_ context.Context, delay time.Duration) error {
		waited += delay
		return nil
	}}
	cost := archiveDayCost * firms.MaxDayRange
	for i := 0; i < budget/cost; i++ {
		if err := w.pace(t.Context(), cost); err != nil {
			t.Fatal(err)
		}
	}
	if waited != firms.TransactionWindow {
		t.Fatalf("spending %d estimated transactions waited %v, want %v", budget, waited, firms.TransactionWindow)
	}
	t.Setenv("FIMRA_FIRMS_BACKFILL_BUDGET", "500")
	if budget, err := installationBackfillBudget(); err != nil || budget != 500 {
		t.Fatalf("configured budget = %d (%v)", budget, err)
	}
	t.Setenv("FIMRA_FIRMS_BACKFILL_BUDGET", "24")
	if _, err := installationBackfillBudget(); err == nil {
		t.Fatal("accepted a budget too small for one chunk")
	}
}
