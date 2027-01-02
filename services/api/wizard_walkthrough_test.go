package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

// TestWizardWalkthroughServer serves the real API for a browser walkthrough of
// the wizard on an empty database. Fire data comes from a made-up Fire Map
// with three districts of the demo state, read every few seconds, so the map
// fills as soon as setup starts. POST /walkthrough/fire-map/new adds a fire in
// each district, and POST /walkthrough/fire-map/late makes the Fire Map an
// hour old. FIRMS is the fake server, which accepts only
// testMapKey. Run it with make wizard-walkthrough.
func TestWizardWalkthroughServer(t *testing.T) {
	if os.Getenv("FIMRA_WALKTHROUGH") != "1" {
		t.Skip("Run make wizard-walkthrough.")
	}
	seconds, _ := strconv.Atoi(envOr("FIMRA_WALKTHROUGH_SECONDS", "900"))
	ctx, cancel := context.WithTimeout(t.Context(), time.Duration(seconds)*time.Second)
	defer cancel()
	cfg := loadConfig()
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	pool, err := pgxpool.New(ctx, cfg.databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if open, err := installOpen(ctx, pool); err != nil || !open {
		t.Fatalf("the walkthrough needs an empty, migrated database (open %v, error %v)", open, err)
	}
	secrets, err := newSettingsCipher(randomSettingsKey(t), "")
	if err != nil {
		t.Fatal(err)
	}
	fake := newFakeFIRMS(t, testMapKey)
	keys := newFIRMSKeys(pool, secrets, "", fake.transport())
	setup, err := openSetup(ctx, pool, cfg.setupCode, logger)
	if err != nil || setup == nil {
		t.Fatalf("set FIMRA_SETUP_CODE: %v", err)
	}
	smtp, err := readSMTPConfig()
	if err != nil {
		t.Fatal(err)
	}
	var email notificationChannel
	if smtp != nil {
		email = smtp
	}
	jobs, err := newJobClient(pool, logger, nil, email, pushSettings{})
	if err != nil {
		t.Fatal(err)
	}
	if err := jobs.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = jobs.Stop(context.Background()) }()
	go func() {
		poller := firmsPollWorker{keys: keys}
		for ctx.Err() == nil {
			if err := poller.poll(ctx, pool, time.Now()); err != nil && ctx.Err() == nil {
				logger.Warn("Walkthrough poll failed", "error", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		}
	}()

	feed, change := walkthroughFireMap(t)
	go func() {
		for ctx.Err() == nil {
			if err := feed.poll(ctx, pool, time.Now()); err != nil && ctx.Err() == nil {
				logger.Warn("Walkthrough Fire Map read failed", "error", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		}
	}()

	provider, err := discoverProvider(ctx, cfg.issuer)
	if err != nil {
		t.Fatal(err)
	}
	auth := newAuthenticator(provider, cfg.issuer, cfg.audience)
	auth.emailEnabled = email != nil
	listener, err := net.Listen("tcp", cfg.httpAddr)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/", newHandler(pool, auth, logger, cfg.corsOrigins, cfg.uploadDir, jobs,
		withSetup(setup, secrets, keys), func(a *api) { a.fireMap = feed }))
	mux.HandleFunc("POST /walkthrough/fire-map/{change}", func(w http.ResponseWriter, r *http.Request) {
		change(r.PathValue("change"))
		// A stale Fire Map is refused, so the last good read stays. Make it an
		// hour old instead of waiting an hour.
		if r.PathValue("change") == "late" {
			if _, err := pool.Exec(r.Context(), `UPDATE agency_public_feed SET map_as_of = now() - interval '1 hour'`); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		w.WriteHeader(http.StatusNoContent)
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { <-ctx.Done(); _ = server.Close() }()
	logger.Info("Walkthrough API listening", "address", listener.Addr().String())
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		t.Fatal(err)
	}
}

// walkthroughFireMap is a made-up Fire Map for the demo state with three
// districts. Middle Vale is shared by two units in the walkthrough, so a new
// fire there waits for a unit. change("new") adds a fire in each district and
// change("late") makes the newest data an hour old.
func walkthroughFireMap(t *testing.T) (*publicFeed, func(string)) {
	var lock sync.Mutex
	files := map[string][]byte{}
	put := func(name string, value any) {
		var data []byte
		if rows, ok := value.([]publishedObservation); ok {
			var buf bytes.Buffer
			gz := gzip.NewWriter(&buf)
			for _, row := range rows {
				_ = json.NewEncoder(gz).Encode(row)
			}
			_ = gz.Close()
			data = buf.Bytes()
		} else {
			data, _ = json.Marshal(value)
		}
		lock.Lock()
		defer lock.Unlock()
		files[name] = data
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		body, ok := files[strings.TrimPrefix(r.URL.Path, "/published/")]
		lock.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(server.Close)

	put("v/areas/areas/index.json", map[string]any{
		"states":                     []map[string]any{{"name": "Demo State", "lgd_code": "97", "map_bounds": []float64{86.19, 16.29, 86.69, 16.55}}},
		"district_registry_template": "areas/state/{lgd}/districts.json",
		"objects":                    map[string]string{"areas/state/97/districts.json": "v/areas/areas/state/97/districts.json"},
	})
	put("v/areas/areas/state/97/districts.json", map[string]any{"places": []map[string]any{
		{"name": "North Hills", "lgd_code": "9701", "state_lgd_code": "97"},
		{"name": "Middle Vale", "lgd_code": "9702", "state_lgd_code": "97"},
		{"name": "South Lake", "lgd_code": "9703", "state_lgd_code": "97"},
	}})
	put("events/changes/latest.json", map[string]any{"schema_version": 1, "epoch": "walkthrough", "floor": "1", "cursor": "1",
		"dossier": "https://fire-map.example.invalid/fires/", "checkpoints": []map[string]string{{"file": "v/seed/events/changes/checkpoint.json"}}})
	put("v/seed/events/changes/checkpoint.json", map[string]any{"schema_version": 1, "epoch": "walkthrough", "cursor": "1", "agency_events": "agency-events.ndjson.gz"})
	put("v/seed/events/changes/agency-events.ndjson.gz", []publishedObservation{})

	type place struct {
		lon, lat float64
		district string
	}
	fires := func(at time.Time, places ...place) []publishedObservation {
		var rows []publishedObservation
		for i, p := range places {
			o := firms.Observation{Latitude: p.lat, Longitude: p.lon, ObservedAt: at.Add(-time.Duration(i*20) * time.Minute),
				Satellite: "N20", Instrument: "VIIRS", Confidence: "n"}
			rows = append(rows, publishedObservation{Schema: 1, Observation: o, Source: firms.Source, Product: "VIIRS_NOAA20_NRT",
				SourceKey: o.SourceKey(firms.Source, "VIIRS_NOAA20_NRT"), State: "97", District: p.district})
		}
		return rows
	}
	now := time.Now().UTC().Truncate(time.Minute)
	first := fires(now.Add(-40*time.Minute), place{86.31, 16.50, "9701"}, place{86.33, 16.49, "9701"}, place{86.45, 16.42, "9702"}, place{86.60, 16.34, "9703"})
	file, asOf := "v/1/agency-observations.ndjson.gz", now.Add(-10*time.Minute)
	put(file, first)
	latest := func() {
		put("latest.json", map[string]any{"map_as_of": asOf, "agency_observations": file, "areas": "v/areas/areas/index.json"})
	}
	latest()
	change := func(kind string) {
		switch kind {
		case "new":
			at := time.Now().UTC().Truncate(time.Minute)
			file, asOf = "v/2/agency-observations.ndjson.gz", at
			put(file, append(first, fires(at.Add(-5*time.Minute), place{86.29, 16.51, "9701"}, place{86.47, 16.41, "9702"}, place{86.62, 16.33, "9703"})...))
		case "late":
			asOf = time.Now().UTC().Add(-time.Hour)
		}
		latest()
	}

	base, err := url.Parse(server.URL + "/published/")
	if err != nil {
		t.Fatal(err)
	}
	return &publicFeed{base: base, stale: 30 * time.Minute, client: server.Client()}, change
}
