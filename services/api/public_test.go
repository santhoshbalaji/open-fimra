package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPublicConfig(t *testing.T) {
	t.Setenv("FIMRA_PROFILE", "")
	if cfg := loadConfig(); cfg.profile != agencyProfile {
		t.Fatalf("default profile = %q", cfg.profile)
	}
	t.Setenv("FIMRA_PROFILE", "public")
	t.Setenv("FIMRA_DATABASE_URL", "")
	t.Setenv("FIMRA_PUBLISH_ORIGINS", "")
	t.Setenv("FIMRA_PUBLIC_CORS_ORIGINS", "")
	t.Setenv("FIMRA_OIDC_DISCOVERY_URL", "http://unused.example.invalid")
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := loadConfig()
	if cfg.issuer != "" || cfg.discoveryURL != "" || cfg.corsOrigins != "*" {
		t.Fatal("public profile should use public-file CORS and skip identity provider settings")
	}
	t.Setenv("FIMRA_PUBLISH_ORIGINS", "https://staging.example.org")
	if got := loadConfig().corsOrigins; got != "https://staging.example.org" {
		t.Fatalf("legacy public CORS setting = %q", got)
	}
	t.Setenv("FIMRA_PUBLIC_CORS_ORIGINS", "https://maps.example.org")
	if got := loadConfig().corsOrigins; got != "https://maps.example.org" {
		t.Fatalf("public CORS setting = %q", got)
	}
	if err := run(context.Background(), cfg, logger); err == nil || !strings.Contains(err.Error(), "FIMRA_DATABASE_URL") {
		t.Fatalf("missing explicit database: %v", err)
	}
	cfg.databaseURL = "unused"
	t.Setenv("FIMRA_INGEST_BOUNDS", "")
	if err := run(context.Background(), cfg, logger); err == nil || !strings.Contains(err.Error(), "FIMRA_INGEST_BOUNDS") {
		t.Fatalf("missing explicit coverage: %v", err)
	}
}

func TestPublishedOGCFiles(t *testing.T) {
	dir := t.TempDir()
	bundle := "v/ogc-" + strings.Repeat("a", 64)
	for _, name := range []string{
		"v/snapshot/ogc/index.json", "v/snapshot/ogc/api.json", "v/snapshot/ogc/conformance.json",
		"v/snapshot/ogc/collections.json", "v/snapshot/ogc/collections/points.json",
		bundle + "/items.geojson", bundle + "/page-2.geojson", bundle + "/items/1.geojson", bundle + "/.objects.json",
	} {
		file := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("{}\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range map[string]string{
		"ogc":                               "v/snapshot/ogc",
		"v/snapshot/ogc/collections/points": "../../../" + filepath.Base(bundle),
	} {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	handler := newPublicHandler(nil, root, "*")
	for _, tc := range []struct {
		path, media, cache string
	}{
		{"ogc", "application/json", "max-age=60"},
		{"ogc/", "application/json", "max-age=60"},
		{"ogc/api", "application/vnd.oai.openapi+json;version=3.0", "max-age=60"},
		{"ogc/conformance", "application/json", "max-age=60"},
		{"ogc/collections", "application/json", "max-age=60"},
		{"ogc/collections/points", "application/json", "max-age=60"},
		{"ogc/collections/points/items?limit=20&bbox=0,0,1,1", "application/geo+json", "max-age=60"},
		{"ogc/collections/points/items.geojson", "application/geo+json", "max-age=60"},
		{"ogc/collections/points/items/1", "application/geo+json", "max-age=60"},
		{bundle + "/page-2.geojson", "application/geo+json", "immutable"},
		{bundle + "/.objects.json", "text/plain; charset=utf-8", "no-store"},
		{"ogc/collections/points/items/2", "text/plain; charset=utf-8", "no-store"},
	} {
		r := httptest.NewRecorder()
		handler.ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/published/"+tc.path, nil))
		status := http.StatusOK
		if tc.cache == "no-store" {
			status = http.StatusNotFound
		}
		if r.Code != status || r.Header().Get("Content-Type") != tc.media ||
			!strings.Contains(r.Header().Get("Cache-Control"), tc.cache) {
			t.Errorf("%s returned %d with headers %v", tc.path, r.Code, r.Header())
		}
	}
}

func TestPublishedFiles(t *testing.T) {
	dir := t.TempDir()
	object := "o/aa/" + strings.Repeat("a", 64) + "-hotspots-7d.fgb"
	mismatched := "o/bb/" + strings.Repeat("a", 64) + "-hotspots-7d.fgb"
	if err := os.WriteFile(filepath.Join(dir, "hotspots.geojson"), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"v/version/hotspots-7d.fgb", "v/version/.state.json", ".publisher/temporary", "latest.json",
		"v/hash/events/.refs.json", "v/hash/events/fixture/outline.geojson",
		"v/feed/events/changes/latest.json", "v/feed/events/changes/summary.atom",
		"v/feed/events/changes/.feed-state.json", object, mismatched, "o/aa/.refs.json", "o/aa/private.sqlite3"} {
		file := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("{}\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	outside := filepath.Join(t.TempDir(), "private.json")
	if err := os.WriteFile(outside, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "private.json")); err != nil {
		t.Fatal(err)
	}
	for _, product := range []string{"areas", "events"} {
		if err := os.Mkdir(filepath.Join(dir, product), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../latest.json", filepath.Join(dir, product, "latest.json")); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("../v/feed/events/changes", filepath.Join(dir, ".publisher/event-feed")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../.publisher/event-feed", filepath.Join(dir, "events/changes")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	const client = "https://maps.example.org"
	const target = "/published/hotspots.geojson"
	handler := newPublicHandler(nil, root, "*")
	request := func(method, url, origin string, headers map[string]string, code int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, url, nil)
		req.Header.Set("Origin", origin)
		for header, value := range headers {
			req.Header.Set(header, value)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != code {
			t.Fatalf("%s %s = %d, want %d", method, url, rec.Code, code)
		}
		return rec
	}
	get := request(http.MethodGet, target, client, nil, http.StatusOK)
	modified := get.Header().Get("Last-Modified")
	if modified == "" || get.Header().Get("Cache-Control") != "public, no-cache" ||
		get.Header().Get("Content-Type") != "application/geo+json" ||
		get.Header().Get("Access-Control-Allow-Origin") != "*" || get.Body.String() != "{}\n" {
		t.Fatalf("unexpected published response: %v %q", get.Header(), get.Body)
	}
	head := request(http.MethodHead, target, client, nil, http.StatusOK)
	if head.Body.Len() != 0 || head.Header().Get("Last-Modified") != modified ||
		head.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("unexpected HEAD response: %v %q", head.Header(), head.Body)
	}
	request(http.MethodGet, target, client, map[string]string{"If-Modified-Since": modified}, http.StatusNotModified)
	rangeReply := request(http.MethodGet, target, client, map[string]string{"Range": "bytes=0-1"}, http.StatusPartialContent)
	if rangeReply.Body.String() != "{}" || rangeReply.Header().Get("Content-Range") != "bytes 0-1/3" ||
		!strings.Contains(rangeReply.Header().Get("Access-Control-Expose-Headers"), "Content-Range") {
		t.Fatalf("unexpected range response: %v %q", rangeReply.Header(), rangeReply.Body)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		preflight := request(http.MethodOptions, target, client, map[string]string{
			"Access-Control-Request-Method": method, "Access-Control-Request-Headers": "Range",
		}, http.StatusNoContent)
		if preflight.Header().Get("Access-Control-Allow-Origin") != "*" ||
			preflight.Header().Get("Access-Control-Allow-Methods") != "GET, HEAD" ||
			!strings.Contains(preflight.Header().Get("Access-Control-Allow-Headers"), "Range") {
			t.Fatalf("unexpected preflight: %v", preflight.Header())
		}
	}
	request(http.MethodOptions, target, client, map[string]string{"Access-Control-Request-Method": "POST"}, http.StatusForbidden)
	request(http.MethodPost, target, client, nil, http.StatusMethodNotAllowed)
	request(http.MethodGet, "/published/private.json", client, nil, http.StatusNotFound)
	request(http.MethodGet, "/published/", client, nil, http.StatusNotFound)
	request(http.MethodGet, "/published/v/version/.state.json", client, nil, http.StatusNotFound)
	request(http.MethodGet, "/published/v/hash/events/.refs.json", client, nil, http.StatusNotFound)
	request(http.MethodGet, "/published/.publisher/temporary", client, nil, http.StatusNotFound)
	for _, name := range []string{mismatched, "o/aa/.refs.json", "o/aa/private.sqlite3", "o/aa/%2erefs.json"} {
		request(http.MethodGet, "/published/"+name, client, nil, http.StatusNotFound)
	}
	request(http.MethodGet, "/published/events/changes/.feed-state.json", client, nil, http.StatusNotFound)
	feed := request(http.MethodGet, "/published/events/changes/latest.json", client, nil, http.StatusOK)
	if feed.Header().Get("ETag") == "" || !strings.Contains(feed.Header().Get("Cache-Control"), "max-age=60") {
		t.Fatalf("unexpected feed pointer headers: %v", feed.Header())
	}
	atom := request(http.MethodGet, "/published/events/changes/summary.atom", client, nil, http.StatusOK)
	if atom.Header().Get("Content-Type") != "application/atom+xml; charset=utf-8" ||
		atom.Header().Get("Cache-Control") != "public, no-cache" {
		t.Fatalf("unexpected Atom headers: %v", atom.Header())
	}
	stamp := time.Now().Truncate(time.Second)
	pointer := filepath.Join(dir, "latest.json")
	if err := os.Chtimes(pointer, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	latest := request(http.MethodGet, "/published/latest.json", client,
		map[string]string{"If-Modified-Since": modified}, http.StatusOK)
	pointerTag := latest.Header().Get("ETag")
	if latest.Header().Get("Cache-Control") != "public, max-age=60, stale-while-revalidate=300, stale-if-error=300" ||
		latest.Header().Get("Last-Modified") != "" || pointerTag == "" {
		t.Fatalf("unexpected pointer cache headers: %v", latest.Header())
	}
	request(http.MethodGet, "/published/latest.json", client, map[string]string{"If-None-Match": pointerTag}, http.StatusNotModified)
	// Simulate an atomic replacement with identical file size and timestamp.
	replacement := filepath.Join(dir, ".latest.json")
	if err := os.WriteFile(replacement, []byte("[]\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(replacement, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, pointer); err != nil {
		t.Fatal(err)
	}
	changed := request(http.MethodGet, "/published/latest.json", client, map[string]string{"If-None-Match": pointerTag}, http.StatusOK)
	if changed.Header().Get("ETag") == pointerTag || changed.Body.String() != "[]\n" {
		t.Fatalf("replacement pointer did not invalidate the old ETag: %v %q", changed.Header(), changed.Body)
	}
	for _, product := range []string{"areas", "events"} {
		alias := request(http.MethodGet, "/published/"+product+"/latest.json", client,
			map[string]string{"If-None-Match": pointerTag}, http.StatusOK)
		if alias.Header().Get("ETag") != changed.Header().Get("ETag") ||
			alias.Header().Get("Cache-Control") != changed.Header().Get("Cache-Control") ||
			alias.Body.String() != changed.Body.String() {
			t.Fatalf("%s pointer did not resolve to the same snapshot: %v %q", product, alias.Header(), alias.Body)
		}
	}
	outline := request(http.MethodGet, "/published/v/hash/events/fixture/outline.geojson", client, nil, http.StatusOK)
	if outline.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" ||
		outline.Header().Get("Content-Type") != "application/geo+json" {
		t.Fatalf("unexpected event outline response: %v", outline.Header())
	}
	fileHead := request(http.MethodHead, "/published/v/version/hotspots-7d.fgb", client, nil, http.StatusOK)
	fileTag := fileHead.Header().Get("ETag")
	if fileTag == "" || fileHead.Header().Get("Last-Modified") == "" || fileHead.Header().Get("Content-Length") != "3" {
		t.Fatalf("missing immutable file validators or size: %v", fileHead.Header())
	}
	flat := request(http.MethodGet, "/published/v/version/hotspots-7d.fgb", client,
		map[string]string{"Range": "bytes=0-1", "If-Range": fileTag}, http.StatusPartialContent)
	if flat.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" ||
		flat.Header().Get("Content-Type") != "application/octet-stream" || flat.Header().Get("ETag") != fileTag || flat.Body.String() != "{}" {
		t.Fatalf("unexpected immutable range response: %v %q", flat.Header(), flat.Body)
	}
	addressed := request(http.MethodGet, "/published/"+object, client, map[string]string{"Range": "bytes=0-1"}, http.StatusPartialContent)
	if addressed.Header().Get("Cache-Control") != flat.Header().Get("Cache-Control") ||
		addressed.Header().Get("Content-Type") != flat.Header().Get("Content-Type") ||
		addressed.Header().Get("Content-Range") != "bytes 0-1/3" || addressed.Body.String() != "{}" {
		t.Fatalf("unexpected content-addressed range response: %v %q", addressed.Header(), addressed.Body)
	}

	for _, url := range []string{"/healthz", "/api/v1/me", "/ogc/workspaces/demo"} {
		code := http.StatusNotFound
		if url == "/healthz" {
			code = http.StatusOK
		}
		if r := request(http.MethodGet, url, client, nil, code); r.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("unexpected CORS for %s", url)
		}
	}
	handler = newPublicHandler(nil, root, client+", https://other.example.org")
	allowed := request(http.MethodGet, target, client, nil, http.StatusOK)
	if allowed.Header().Get("Access-Control-Allow-Origin") != client || allowed.Header().Get("Vary") != "Origin" {
		t.Fatalf("unexpected allowlist response: %v", allowed.Header())
	}
	disallowed := request(http.MethodGet, target, "https://unlisted.example.org", nil, http.StatusOK)
	if disallowed.Header().Get("Access-Control-Allow-Origin") != "" || disallowed.Header().Get("Vary") != "Origin" {
		t.Fatalf("unexpected disallowed response: %v", disallowed.Header())
	}
	request(http.MethodOptions, target, "https://unlisted.example.org",
		map[string]string{"Access-Control-Request-Method": "GET"}, http.StatusForbidden)
}
