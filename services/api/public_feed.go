package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

//go:embed public_feed_observations.sql
var publicObservationLinksSQL string

//go:embed public_feed_places.sql
var publicFeedPlacesSQL string

// The agency edition reads the public Fire Map from the first day. "off"
// makes an installation send no request to it at all.
const defaultPublicFeedBaseURL = "https://data.fimra.cloud/published/"

// Requests name only the software, never the department.
const publicFeedUserAgent = "Open-FIMRA-agency"

type publicFeed struct {
	base     *url.URL
	interval time.Duration
	stale    time.Duration
	client   *http.Client

	// The snapshot pointer changes every few minutes; the files it names never
	// change. Both are kept for the next read.
	mu         sync.Mutex
	etag       string
	checkpoint publicMapCheckpoint
	files      map[string][]byte

	land landTiles
}

func publicFeedBaseURL() (*url.URL, error) {
	raw := strings.TrimSpace(envOr("FIMRA_PUBLIC_FEED_BASE_URL", defaultPublicFeedBaseURL))
	if raw == "off" {
		return nil, nil
	}
	base, err := url.Parse(raw)
	if err != nil || base.Hostname() == "" || (base.Scheme != "https" && base.Scheme != "http") ||
		base.User != nil || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" {
		return nil, errors.New("FIMRA_PUBLIC_FEED_BASE_URL must be off or an HTTP(S) publication directory URL without credentials, query or fragment")
	}
	base.Path = strings.TrimRight(base.Path, "/") + "/"
	base.RawPath = ""
	return base, nil
}

func readPublicFeed() (*publicFeed, error) {
	base, err := publicFeedBaseURL()
	if err != nil || base == nil {
		return nil, err
	}
	interval, err := time.ParseDuration(envOr("FIMRA_PUBLIC_FEED_POLL_INTERVAL", "5m"))
	if err != nil || interval < time.Minute {
		return nil, errors.New("FIMRA_PUBLIC_FEED_POLL_INTERVAL must be a duration of at least 1m")
	}
	stale, err := time.ParseDuration(envOr("FIMRA_PUBLIC_FEED_STALE_AFTER", "30m"))
	if err != nil || stale <= 0 {
		return nil, errors.New("FIMRA_PUBLIC_FEED_STALE_AFTER must be a positive duration")
	}
	return &publicFeed{base: base, interval: interval, stale: stale, client: &http.Client{
		Timeout:       2 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

type publicFeedArgs struct{}

func (publicFeedArgs) Kind() string { return "agency_public_feed" }

type publicFeedWorker struct {
	river.WorkerDefaults[publicFeedArgs]
	pool *pgxpool.Pool
	feed *publicFeed
}

func (*publicFeedWorker) Timeout(*river.Job[publicFeedArgs]) time.Duration { return 10 * time.Minute }

func (w *publicFeedWorker) Work(ctx context.Context, _ *river.Job[publicFeedArgs]) error {
	return w.feed.poll(ctx, w.pool, time.Now().UTC())
}

func (f *publicFeed) addJob(pool *pgxpool.Pool, workers *river.Workers, queues map[string]river.QueueConfig) periodicJob {
	const queue = "agency_public_feed"
	queues[queue] = river.QueueConfig{MaxWorkers: 1}
	river.AddWorker(workers, &publicFeedWorker{pool: pool, feed: f})
	return newPeriodicJob(f.interval, publicFeedArgs{}, river.InsertOpts{
		Queue: queue, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{ByQueue: true},
	})
}

func (f *publicFeed) preferred(ctx context.Context, db ingestDB) bool {
	if f == nil {
		return false
	}
	var preferred bool
	err := db.QueryRow(ctx, `SELECT fresh_until > clock_timestamp() FROM agency_public_feed WHERE base_url=$1 AND fresh_until IS NOT NULL`,
		f.base.String()).Scan(&preferred)
	return err == nil && preferred
}

type publicFeedState struct {
	epoch        string
	sequence     int64
	observations string
	coverage     []byte
}

type publicMapCheckpoint struct {
	MapAsOf      time.Time `json:"map_as_of"`
	Observations string    `json:"agency_observations"`
	Digest       string    `json:"agency_observations_sha256"`
	Areas        string    `json:"areas"`
}

// publicFeedOn reads the installation's switch. It is on until an
// administrator turns it off.
func publicFeedOn(ctx context.Context, db rowQuerier) (bool, error) {
	on := true
	err := db.QueryRow(ctx, `SELECT enabled FROM install_public_feed`).Scan(&on)
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	return on, err
}

func (f *publicFeed) poll(ctx context.Context, db ingestDB, now time.Time) error {
	on, err := publicFeedOn(ctx, db)
	if err != nil {
		return err
	}
	if !on {
		// The department's own sources take over at once.
		_, err := db.Exec(ctx, `UPDATE agency_public_feed SET fresh_until=NULL WHERE base_url=$1`, f.base.String())
		return err
	}
	err = f.sync(ctx, db, now)
	if err != nil {
		finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, invalidateErr := db.Exec(finish, `UPDATE agency_public_feed SET fresh_until=NULL, failed_at=clock_timestamp() WHERE base_url=$1`, f.base.String())
		return errors.Join(err, invalidateErr)
	}
	return nil
}

func (f *publicFeed) sync(ctx context.Context, db ingestDB, now time.Time) error {
	base := f.base.String()
	if _, err := db.Exec(ctx, `INSERT INTO agency_public_feed (base_url) VALUES ($1)
		ON CONFLICT (singleton) DO UPDATE SET base_url=excluded.base_url,epoch='',sequence=0,
			observations_file='',coverage_key=NULL,fresh_until=NULL
		WHERE agency_public_feed.base_url<>excluded.base_url`, base); err != nil {
		return err
	}
	var state publicFeedState
	if err := db.QueryRow(ctx, `SELECT epoch,sequence,observations_file,coverage_key FROM agency_public_feed WHERE base_url=$1`, base).
		Scan(&state.epoch, &state.sequence, &state.observations, &state.coverage); err != nil {
		return err
	}
	checkpoint, err := f.latest(ctx)
	if err != nil {
		return err
	}
	if checkpoint.MapAsOf.Before(now.Add(-f.stale)) || checkpoint.MapAsOf.After(now.Add(time.Minute)) {
		return errors.New("Fire Map observation snapshot is stale or has an invalid cutoff")
	}
	if !immutablePublicationPath(checkpoint.Observations) {
		return errors.New("Fire Map observation snapshot is unavailable")
	}
	coverage, err := loadIngestCoverage(ctx, db)
	if err != nil {
		return err
	}
	key := coverageKey(coverage.shape)
	token := checkpoint.Observations
	if len(checkpoint.Digest) == 64 {
		token = checkpoint.Digest
	}
	if coverage.shape != nil && (state.observations != token || !bytes.Equal(state.coverage, key)) {
		if err := f.syncObservations(ctx, db, checkpoint, coverage); err != nil {
			return err
		}
		if _, err := db.Exec(ctx, `UPDATE agency_public_feed SET observations_file=$2,coverage_key=$3 WHERE base_url=$1`,
			base, token, key); err != nil {
			return err
		}
	}
	if err := f.syncEvents(ctx, db, state); err != nil {
		return err
	}
	_, err = db.Exec(ctx, `UPDATE agency_public_feed SET fresh_until=$2, map_as_of=$3, checked_at=clock_timestamp(), failed_at=NULL
		WHERE base_url=$1`, base, checkpoint.MapAsOf.Add(f.stale), checkpoint.MapAsOf)
	return err
}

// latest reads the snapshot pointer, asking the server only for a newer one.
func (f *publicFeed) latest(ctx context.Context) (publicMapCheckpoint, error) {
	f.mu.Lock()
	etag, cached := f.etag, f.checkpoint
	f.mu.Unlock()
	req, err := f.request(ctx, "latest.json")
	if err != nil {
		return cached, err
	}
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	res, err := f.client.Do(req)
	if err != nil {
		return cached, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotModified && etag != "" {
		return cached, nil
	}
	var checkpoint publicMapCheckpoint
	if err := decodePublication(res, "latest.json", &checkpoint); err != nil {
		return checkpoint, err
	}
	f.mu.Lock()
	f.etag, f.checkpoint = res.Header.Get("ETag"), checkpoint
	f.mu.Unlock()
	return checkpoint, nil
}

func immutablePublicationPath(file string) bool {
	return publicationObjectName(file) != "" || fs.ValidPath(file) &&
		strings.HasPrefix(file, "v/") && strings.Count(file, "/") >= 2 && !strings.ContainsAny(file, "\\%?#")
}

func (f *publicFeed) request(ctx context.Context, file string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.base.JoinPath(file).String(), nil)
	if err == nil {
		req.Header.Set("User-Agent", publicFeedUserAgent)
	}
	return req, err
}

func (f *publicFeed) get(ctx context.Context, file string) (io.ReadCloser, error) {
	req, err := f.request(ctx, file)
	if err != nil {
		return nil, err
	}
	res, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return nil, fmt.Errorf("Fire Map publication %s returned HTTP %d", file, res.StatusCode)
	}
	return res.Body, nil
}

func (f *publicFeed) readJSON(ctx context.Context, file string, value any) error {
	req, err := f.request(ctx, file)
	if err != nil {
		return err
	}
	res, err := f.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	return decodePublication(res, file, value)
}

const maxPublicationJSON = 128 << 10

func decodePublication(res *http.Response, file string, value any) error {
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("Fire Map publication %s returned HTTP %d", file, res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxPublicationJSON+1))
	if err != nil {
		return err
	}
	if len(data) > maxPublicationJSON {
		return fmt.Errorf("Fire Map publication %s exceeds the JSON size limit", file)
	}
	if err := json.Unmarshal(data, value); err != nil {
		return fmt.Errorf("invalid Fire Map publication %s: %w", file, err)
	}
	return nil
}

func (f *publicFeed) readLines(ctx context.Context, file string, limit int64, visit func([]byte) error) error {
	if !immutablePublicationPath(file) {
		return errors.New("invalid Fire Map file reference")
	}
	body, err := f.get(ctx, file)
	if err != nil {
		return err
	}
	defer body.Close()
	stream, err := gzip.NewReader(body)
	if err != nil {
		return err
	}
	defer stream.Close()
	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 64<<10), 4<<20)
	var bytes int64
	for scanner.Scan() {
		bytes += int64(len(scanner.Bytes())) + 1
		if bytes > limit {
			return errors.New("Fire Map publication exceeds the decompression limit")
		}
		if err := visit(scanner.Bytes()); err != nil {
			return err
		}
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("read Fire Map publication %s: %w", file, err)
	}
	return nil
}

type publishedObservation struct {
	firms.Observation
	Schema    int    `json:"schema_version"`
	Source    string `json:"source"`
	Product   string `json:"product"`
	SourceKey string `json:"source_key"`
	State     string `json:"state_lgd_code"`
	District  string `json:"district_lgd_code"`
}

type publishedPlace struct {
	SourceKey  string    `json:"source_key"`
	Source     string    `json:"source"`
	State      string    `json:"state_code"`
	District   *string   `json:"district_code"`
	ObservedAt time.Time `json:"observed_at"`
}

func (f *publicFeed) syncObservations(ctx context.Context, db ingestDB, checkpoint publicMapCheckpoint, coverage ingestCoverage) error {
	type product struct{ source, name string }
	batches := make(map[product][]firms.Observation)
	places := []publishedPlace{}
	start := checkpoint.MapAsOf.Add(-24 * time.Hour)
	err := f.readLines(ctx, checkpoint.Observations, 32<<20, func(line []byte) error {
		var row publishedObservation
		if err := json.Unmarshal(line, &row); err != nil {
			return err
		}
		if row.Schema != 1 || !validPublishedSourceKey(row.SourceKey) ||
			!strings.HasPrefix(row.SourceKey, row.Source+":"+row.Product+":") ||
			row.ObservedAt.Before(start.Add(-detectionCopyWindow)) || row.ObservedAt.After(checkpoint.MapAsOf.Add(detectionCopyWindow)) ||
			row.Longitude < -180 || row.Longitude > 180 || row.Latitude < -90 || row.Latitude > 90 ||
			(row.DayNight != "" && row.DayNight != "D" && row.DayNight != "N") {
			return errors.New("invalid Fire Map observation")
		}
		box := coverage.box
		if row.Longitude < box.West || row.Longitude > box.East || row.Latitude < box.South || row.Latitude > box.North {
			return nil
		}
		row.PublishedSourceKey = row.SourceKey
		if placeCode.MatchString(row.State) {
			place := publishedPlace{SourceKey: row.SourceKey, Source: row.Source, State: row.State, ObservedAt: row.ObservedAt}
			if placeCode.MatchString(row.District) {
				place.District = &row.District
			}
			places = append(places, place)
		}
		key := product{row.Source, row.Product}
		batches[key] = append(batches[key], row.Observation)
		return nil
	})
	if err != nil {
		return err
	}
	// Places first, so new hotspots find their unit when they are matched.
	encoded, err := json.Marshal(places)
	if err != nil {
		return err
	}
	if _, err := db.Exec(ctx, `INSERT INTO detection_places AS p (source_key, state_code, district_code, observed_at)
		SELECT DISTINCT ON (source_key) source_key, state_code, district_code, observed_at
		FROM jsonb_to_recordset($1::jsonb) r(source_key text, state_code text, district_code text, observed_at timestamptz)
		ORDER BY source_key
		ON CONFLICT (source_key) DO UPDATE SET state_code=excluded.state_code, district_code=excluded.district_code
		WHERE (p.state_code, p.district_code) IS DISTINCT FROM (excluded.state_code, excluded.district_code)`, encoded); err != nil {
		return fmt.Errorf("save Fire Map places: %w", err)
	}
	for key, rows := range batches {
		_, err := runIngest(ctx, db, ingestRun{Kind: runImport, Source: key.source, Product: key.name,
			Coverage: coverage.shape, WindowStart: start, WindowEnd: checkpoint.MapAsOf, publicFeed: true},
			func(context.Context) ([]firms.Observation, error) { return rows, nil })
		if err != nil {
			return err
		}
	}
	// The department's own records of the same hotspots may have waited for
	// a place. Match them now.
	var ids []int64
	var times []time.Time
	if err := db.QueryRow(ctx, publicFeedPlacesSQL, encoded, detectionCopyWindow).Scan(&ids, &times); err != nil {
		return fmt.Errorf("find records that waited for a Fire Map place: %w", err)
	}
	if len(ids) > 0 {
		if _, err := matchDetections(ctx, db, ids, times); err != nil {
			return err
		}
	}
	return nil
}

// LGD codes of states and districts.
var placeCode = regexp.MustCompile(`^[0-9]{1,6}$`)

func validPublishedSourceKey(key string) bool {
	source, rest, ok := strings.Cut(key, ":")
	product, native, hasProduct := strings.Cut(rest, ":")
	return ok && hasProduct && product != "" && native != "" && len(key) <= 512 &&
		(source == "firms" || source == "noaa_nodd" || source == "cdse")
}

func publicationSibling(file, sibling, expected string) (string, error) {
	if sibling != expected || !immutablePublicationPath(file) {
		return "", errors.New("invalid Fire Map companion file reference")
	}
	return path.Join(path.Dir(file), sibling), nil
}
