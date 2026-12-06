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
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

//go:embed public_feed_observations.sql
var publicObservationLinksSQL string

type publicFeed struct {
	base     *url.URL
	interval time.Duration
	stale    time.Duration
	client   *http.Client
}

func publicFeedBaseURL() (*url.URL, error) {
	raw := strings.TrimSpace(envOr("FIMRA_PUBLIC_FEED_BASE_URL", ""))
	if raw == "" {
		return nil, nil
	}
	base, err := url.Parse(raw)
	if err != nil || base.Hostname() == "" || (base.Scheme != "https" && base.Scheme != "http") ||
		base.User != nil || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" {
		return nil, errors.New("FIMRA_PUBLIC_FEED_BASE_URL must be an HTTP(S) publication directory URL without credentials, query or fragment")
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

func (f *publicFeed) addJob(pool *pgxpool.Pool, workers *river.Workers, queues map[string]river.QueueConfig) *river.PeriodicJob {
	const queue = "agency_public_feed"
	queues[queue] = river.QueueConfig{MaxWorkers: 1}
	river.AddWorker(workers, &publicFeedWorker{pool: pool, feed: f})
	return river.NewPeriodicJob(river.PeriodicInterval(f.interval), func() (river.JobArgs, *river.InsertOpts) {
		return publicFeedArgs{}, &river.InsertOpts{Queue: queue, MaxAttempts: 1, UniqueOpts: river.UniqueOpts{
			ByQueue: true, ByState: []rivertype.JobState{
				rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRunning,
				rivertype.JobStateRetryable, rivertype.JobStateScheduled,
			},
		}}
	}, &river.PeriodicJobOpts{RunOnStart: true})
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
}

func (f *publicFeed) poll(ctx context.Context, db ingestDB, now time.Time) error {
	err := f.sync(ctx, db, now)
	if err != nil {
		finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, invalidateErr := db.Exec(finish, `UPDATE agency_public_feed SET fresh_until=NULL WHERE base_url=$1`, f.base.String())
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
	var checkpoint publicMapCheckpoint
	if err := f.readJSON(ctx, "latest.json", &checkpoint); err != nil {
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
	_, err = db.Exec(ctx, `UPDATE agency_public_feed SET fresh_until=$2 WHERE base_url=$1`, base,
		checkpoint.MapAsOf.Add(f.stale))
	return err
}

func immutablePublicationPath(file string) bool {
	return publicationObjectName(file) != "" || fs.ValidPath(file) &&
		strings.HasPrefix(file, "v/") && strings.Count(file, "/") >= 2 && !strings.ContainsAny(file, "\\%?#")
}

func (f *publicFeed) get(ctx context.Context, file string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.base.JoinPath(file).String(), nil)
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
	body, err := f.get(ctx, file)
	if err != nil {
		return err
	}
	defer body.Close()
	const maxPointer = 128 << 10
	data, err := io.ReadAll(io.LimitReader(body, maxPointer+1))
	if err != nil {
		return err
	}
	if len(data) > maxPointer {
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
}

func (f *publicFeed) syncObservations(ctx context.Context, db ingestDB, checkpoint publicMapCheckpoint, coverage ingestCoverage) error {
	type product struct{ source, name string }
	batches := make(map[product][]firms.Observation)
	start := checkpoint.MapAsOf.Add(-24 * time.Hour)
	err := f.readLines(ctx, checkpoint.Observations, 32<<20, func(line []byte) error {
		var row publishedObservation
		if err := json.Unmarshal(line, &row); err != nil {
			return err
		}
		if row.Schema != 1 || !validPublishedSourceKey(row.SourceKey) ||
			!strings.HasPrefix(row.SourceKey, row.Source+":"+row.Product+":") ||
			row.ObservedAt.Before(start.Add(-2*time.Minute)) || row.ObservedAt.After(checkpoint.MapAsOf.Add(2*time.Minute)) ||
			row.Longitude < -180 || row.Longitude > 180 || row.Latitude < -90 || row.Latitude > 90 ||
			(row.DayNight != "" && row.DayNight != "D" && row.DayNight != "N") {
			return errors.New("invalid Fire Map observation")
		}
		box := coverage.box
		if row.Longitude < box.West || row.Longitude > box.East || row.Latitude < box.South || row.Latitude > box.North {
			return nil
		}
		row.PublishedSourceKey = row.SourceKey
		key := product{row.Source, row.Product}
		batches[key] = append(batches[key], row.Observation)
		return nil
	})
	if err != nil {
		return err
	}
	for key, rows := range batches {
		_, err := runIngest(ctx, db, ingestRun{Kind: runImport, Source: key.source, Product: key.name,
			Coverage: coverage.shape, WindowStart: start, WindowEnd: checkpoint.MapAsOf, publicFeed: true},
			func(context.Context) ([]firms.Observation, error) { return rows, nil })
		if err != nil {
			return err
		}
	}
	return nil
}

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
