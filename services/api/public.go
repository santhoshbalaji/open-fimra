package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var publicationObject = regexp.MustCompile(`^o/([0-9a-f]{2})/([0-9a-f]{64})-([A-Za-z0-9][A-Za-z0-9._-]*)$`)

func publicationObjectName(name string) string {
	parts := publicationObject.FindStringSubmatch(name)
	if len(parts) == 0 || !strings.HasPrefix(parts[2], parts[1]) {
		return ""
	}
	return parts[3]
}

// Map the extensionless OGC resources to their prebuilt files. Query
// parameters play no part in selecting the file.
func ogcPublicationFile(name string) string {
	switch name {
	case "ogc":
		return "ogc/index.json"
	case "ogc/api", "ogc/conformance", "ogc/collections":
		return name + ".json"
	}
	if resource, ok := strings.CutPrefix(name, "ogc/collections/"); ok {
		parts := strings.Split(resource, "/")
		switch {
		case len(parts) == 1 && path.Ext(name) == "":
			return name + ".json"
		case len(parts) == 2 && parts[1] == "items":
			return name + ".geojson"
		case len(parts) == 3 && parts[1] == "items" && path.Ext(name) == "":
			return name + ".geojson"
		}
	}
	return name
}

func checkPublicDatabase(ctx context.Context, db rowQuerier) error {
	var hasWorkspaces bool
	if err := db.QueryRow(ctx, "SELECT EXISTS (SELECT FROM workspaces)").Scan(&hasWorkspaces); err != nil {
		return fmt.Errorf("could not check the public database: %w", err)
	}
	if hasWorkspaces {
		return fmt.Errorf("the public profile requires a separate database with no agency workspaces")
	}
	return nil
}

func newPublicHandler(pool *pgxpool.Pool, files *os.Root, origins string) http.Handler {
	router := chi.NewRouter()
	api{pool: pool}.mountProbes(router)
	if files != nil {
		serve := publishedFiles(files, origins)
		router.Get("/published/*", serve)
		router.Head("/published/*", serve)
		router.Options("/published/*", serve)
	}
	return router
}

func publishedFiles(root *os.Root, origins string) http.HandlerFunc {
	allowed := make(map[string]bool)
	for _, origin := range strings.Split(origins, ",") {
		if origin = strings.TrimSpace(origin); origin != "" {
			allowed[origin] = true
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		name := chi.URLParam(r, "*")
		if name == "ogc/" {
			name = "ogc"
		}
		if name == "." || !fs.ValidPath(name) || strings.HasPrefix(name, ".") || strings.Contains(name, "/.") {
			http.NotFound(w, r)
			return
		}
		name = ogcPublicationFile(name)
		ogc := strings.HasPrefix(name, "ogc/")
		filename := path.Base(name)
		object := publicationObjectName(name)
		if strings.HasPrefix(name, "o/") {
			if object == "" {
				http.NotFound(w, r)
				return
			}
			filename = object
		}
		// Serve regular files only. OpenRoot also confines symlinks to the
		// publication directory.
		info, err := root.Stat(name)
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		h.Set("X-Content-Type-Options", "nosniff")
		if !allowed["*"] {
			h.Add("Vary", "Origin")
		}
		origin := r.Header.Get("Origin")
		allow := origin != "" && (allowed["*"] || allowed[origin])
		if r.Method == http.MethodOptions {
			method := r.Header.Get("Access-Control-Request-Method")
			if !allow || (method != http.MethodGet && method != http.MethodHead) {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			h.Set("Access-Control-Allow-Methods", "GET, HEAD")
			h.Set("Access-Control-Allow-Headers", "Range, If-Modified-Since, If-None-Match")
		}
		if allowed["*"] || allow {
			if allowed["*"] {
				origin = "*"
			}
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		file, err := root.Open(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		info, err = file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		modified := info.ModTime()
		etag := fmt.Sprintf(`"%x-%x"`, modified.UnixNano(), info.Size())
		switch {
		case object != "" || strings.HasPrefix(name, "v/") && strings.Contains(name[2:], "/"):
			h.Set("Cache-Control", "public, max-age=31536000, immutable")
		case ogc:
			h.Set("Cache-Control", "public, max-age=60, stale-while-revalidate=30, stale-if-error=300")
			modified = time.Time{}
		case path.Base(name) == "latest.json":
			digest := sha256.New()
			if _, err := io.Copy(digest, file); err != nil {
				http.Error(w, "could not read publication pointer", http.StatusInternalServerError)
				return
			}
			if _, err := file.Seek(0, io.SeekStart); err != nil {
				http.Error(w, "could not read publication pointer", http.StatusInternalServerError)
				return
			}
			etag = fmt.Sprintf(`"%x"`, digest.Sum(nil))
			h.Set("Cache-Control", "public, max-age=60, stale-while-revalidate=300, stale-if-error=300")
			// A timestamp rounded to seconds cannot distinguish atomic pointer replacements.
			modified = time.Time{}
		default:
			h.Set("Cache-Control", "public, no-cache")
		}
		h.Set("ETag", etag)
		switch strings.ToLower(path.Ext(name)) {
		case ".json":
			if name == "ogc/api.json" {
				h.Set("Content-Type", "application/vnd.oai.openapi+json;version=3.0")
			} else if ogc {
				h.Set("Content-Type", "application/json")
			}
		case ".atom":
			h.Set("Content-Type", "application/atom+xml; charset=utf-8")
		case ".csv":
			h.Set("Content-Type", "text/csv; charset=utf-8")
		case ".geojson":
			h.Set("Content-Type", "application/geo+json")
		case ".parquet", ".geoparquet":
			h.Set("Content-Type", "application/vnd.apache.parquet")
			if object != "" {
				h.Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
			}
		case ".fgb", ".pmtiles":
			h.Set("Content-Type", "application/octet-stream")
		case ".gz":
			h.Set("Content-Type", "application/gzip")
		}
		http.ServeContent(w, r, filename, modified, file)
	}
}
