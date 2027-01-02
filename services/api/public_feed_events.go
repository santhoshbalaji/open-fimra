package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const publicEventLock = "SELECT pg_advisory_xact_lock(hashtext('open-fimra:agency-public-events'))"

var publicEventID = regexp.MustCompile(`^IN-[0-9]{4}-[A-Z2-7]{26}$`)

//go:embed public_feed_events.sql
var applyPublicEventsSQL string

//go:embed public_feed_event_links.sql
var movePublicEventLinksSQL string

type publicEventPointer struct {
	Schema  int    `json:"schema_version"`
	Epoch   string `json:"epoch"`
	Cursor  int64  `json:"cursor,string"`
	Floor   int64  `json:"floor,string"`
	Head    string `json:"head"`
	Dossier string `json:"dossier"`
	Daily   []struct {
		File string `json:"file"`
	} `json:"checkpoints"`
}

type publicEventBatch struct {
	Schema   int    `json:"schema_version"`
	Epoch    string `json:"epoch"`
	After    int64  `json:"after,string"`
	Through  int64  `json:"through,string"`
	Records  int    `json:"records"`
	Data     string `json:"data"`
	Previous string `json:"previous"`
	file     string
}

type publicEventRecord struct {
	Schema     int       `json:"schema_version"`
	Sequence   int64     `json:"sequence,string"`
	ID         string    `json:"id"`
	Revision   int       `json:"revision"`
	Updated    time.Time `json:"recorded_at"`
	Tombstone  string    `json:"tombstone"`
	Merge      string    `json:"merged_into"`
	Successors []string  `json:"successors"`
	Detail     string    `json:"detail"`
	Summary    *struct {
		First  time.Time `json:"first_seen"`
		Last   time.Time `json:"last_seen"`
		Status struct {
			Text string `json:"text"`
		} `json:"status"`
	} `json:"summary"`
	Association *struct {
		Location []float64 `json:"location"`
		Keys     []string  `json:"source_keys"`
	} `json:"association"`
}

func (f *publicFeed) syncEvents(ctx context.Context, db ingestDB, state publicFeedState) error {
	var pointer publicEventPointer
	if err := f.readJSON(ctx, "events/changes/latest.json", &pointer); err != nil {
		return err
	}
	if pointer.Schema != 1 || pointer.Epoch == "" || len(pointer.Epoch) > 128 || pointer.Floor < 0 ||
		pointer.Cursor < pointer.Floor || len(pointer.Daily) == 0 {
		return errors.New("invalid Fire Map event pointer")
	}
	var dossier *url.URL
	if pointer.Dossier != "" {
		value, err := url.Parse(pointer.Dossier)
		if err != nil || value.Scheme != "https" || value.Hostname() == "" || value.User != nil ||
			value.RawQuery != "" || value.ForceQuery || value.Fragment != "" {
			return errors.New("invalid Fire Map dossier URL")
		}
		dossier = value
	}
	if state.epoch != pointer.Epoch || state.sequence < pointer.Floor {
		var err error
		state, err = f.resetEvents(ctx, db, pointer, dossier)
		if err != nil {
			return err
		}
	}
	if state.sequence > pointer.Cursor {
		return errors.New("Fire Map event pointer is behind the saved cursor")
	}
	batches, err := f.eventBatches(ctx, pointer, state.sequence)
	if err != nil {
		return err
	}
	for _, batch := range batches {
		file, err := publicationSibling(batch.file, batch.Data, "changes.ndjson.gz")
		if err != nil {
			return err
		}
		if err := f.applyEvents(ctx, db, file, pointer.Epoch, batch.Through, state.sequence, &batch, dossier, false); err != nil {
			return err
		}
		state.sequence = batch.Through
	}
	// A ledger advance can lack public records.
	_, err = db.Exec(ctx, `UPDATE agency_public_feed SET sequence=$2 WHERE base_url=$1`, f.base.String(), pointer.Cursor)
	return err
}

func (f *publicFeed) resetEvents(ctx context.Context, db ingestDB, pointer publicEventPointer, dossier *url.URL) (publicFeedState, error) {
	file := pointer.Daily[len(pointer.Daily)-1].File
	if !immutablePublicationPath(file) {
		return publicFeedState{}, errors.New("invalid Fire Map event checkpoint reference")
	}
	var checkpoint struct {
		Schema       int    `json:"schema_version"`
		Epoch        string `json:"epoch"`
		Cursor       int64  `json:"cursor,string"`
		Events       string `json:"agency_events"`
		ScopeLimited bool   `json:"scope_limited"`
	}
	if err := f.readJSON(ctx, file, &checkpoint); err != nil {
		return publicFeedState{}, err
	}
	if checkpoint.Schema != 1 || checkpoint.Epoch != pointer.Epoch || checkpoint.Cursor < pointer.Floor ||
		checkpoint.Cursor > pointer.Cursor {
		return publicFeedState{}, errors.New("invalid Fire Map event checkpoint")
	}
	data, err := publicationSibling(file, checkpoint.Events, "agency-events.ndjson.gz")
	if err != nil {
		return publicFeedState{}, err
	}
	err = f.applyEvents(ctx, db, data, checkpoint.Epoch, checkpoint.Cursor, 0, nil, dossier, !checkpoint.ScopeLimited)
	return publicFeedState{epoch: checkpoint.Epoch, sequence: checkpoint.Cursor}, err
}

func (f *publicFeed) eventBatches(ctx context.Context, pointer publicEventPointer, after int64) ([]publicEventBatch, error) {
	var batches []publicEventBatch
	ceiling := pointer.Cursor
	for file := pointer.Head; file != "" && after < ceiling; {
		if len(batches) == 4096 || !immutablePublicationPath(file) {
			return nil, errors.New("invalid Fire Map event batch chain")
		}
		batch := publicEventBatch{file: file}
		if err := f.readJSON(ctx, file, &batch); err != nil {
			return nil, err
		}
		if batch.Schema != 1 || batch.Epoch != pointer.Epoch || batch.Through > ceiling ||
			(len(batches) > 0 && batch.Through != ceiling) || batch.After < 0 || batch.After >= batch.Through ||
			batch.Records < 1 || batch.Records > 512 {
			return nil, errors.New("invalid Fire Map event batch metadata")
		}
		if batch.Through <= after {
			break
		}
		batches = append(batches, batch)
		file, ceiling = batch.Previous, batch.After
	}
	if len(batches) > 0 && ceiling > after {
		return nil, errors.New("Fire Map event batch chain has a gap")
	}
	slices.Reverse(batches)
	return batches, nil
}

func (f *publicFeed) applyEvents(ctx context.Context, db ingestDB, file, epoch string, through, after int64, batch *publicEventBatch, dossier *url.URL, clearMissing bool) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `CREATE TEMP TABLE public_event_updates (
			id text, revision int, sequence bigint, updated_at timestamptz, status text, detail_url text,
			first_seen timestamptz, last_seen timestamptz, lon float8, lat float8,
			source_keys text[], successors text[], applied boolean DEFAULT false
		) ON COMMIT DROP`)
		if err != nil {
			return err
		}
		columns := []string{"id", "revision", "sequence", "updated_at", "status", "detail_url", "first_seen", "last_seen", "lon", "lat", "source_keys", "successors"}
		rows := make([][]any, 0, 512)
		flush := func() error {
			if len(rows) == 0 {
				return nil
			}
			_, err := tx.CopyFrom(ctx, pgx.Identifier{"public_event_updates"}, columns, pgx.CopyFromRows(rows))
			rows = rows[:0]
			return err
		}
		var seen int
		var previous int64
		if batch != nil {
			previous = batch.After
		}
		err = f.readLines(ctx, file, 512<<20, func(line []byte) error {
			var row publicEventRecord
			if err := json.Unmarshal(line, &row); err != nil {
				return err
			}
			if batch != nil {
				seen++
				if seen > batch.Records || row.Sequence <= previous || row.Sequence > through {
					return errors.New("invalid Fire Map event sequence")
				}
				previous = row.Sequence
				if row.Sequence <= after {
					return nil
				}
			}
			values, err := f.eventValues(row, dossier)
			if err != nil {
				return err
			}
			rows = append(rows, values)
			if len(rows) == cap(rows) {
				return flush()
			}
			return nil
		})
		if err != nil {
			return err
		}
		if batch != nil && (seen != batch.Records || previous != through) {
			return errors.New("incomplete Fire Map event batch")
		}
		if err := flush(); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, publicEventLock); err != nil {
			return err
		}
		// The whole country arrives on the first read. Without counts for the new
		// table the database compares every event with every other one.
		if _, err := tx.Exec(ctx, "ANALYZE public_event_updates"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, applyPublicEventsSQL, batch == nil, clearMissing); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, movePublicEventLinksSQL); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "DROP TABLE public_event_updates"); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE agency_public_feed SET epoch=$2, sequence=$3 WHERE base_url=$1`, f.base.String(), epoch, through)
		return err
	})
}

func (f *publicFeed) eventValues(row publicEventRecord, dossier *url.URL) ([]any, error) {
	invalid := fmt.Errorf("invalid Fire Map event record for %q", row.ID)
	if row.Schema != 1 || !publicEventID.MatchString(row.ID) || row.Revision < 1 || row.Updated.IsZero() {
		return nil, invalid
	}
	var status, detail *string
	var first, last *time.Time
	var lon, lat *float64
	var keys, successors []string
	if row.Summary != nil {
		s := row.Summary
		if row.Tombstone != "" || row.Merge != "" || s.First.IsZero() || s.Last.Before(s.First) ||
			s.Status.Text == "" || len(s.Status.Text) > 240 || !immutablePublicationPath(row.Detail) ||
			!strings.HasSuffix(row.Detail, "/events/"+row.ID+"/summary.json") {
			return nil, invalid
		}
		link := f.base.JoinPath(row.Detail).String()
		if dossier != nil {
			page := *dossier
			page.RawQuery = url.Values{"id": {row.ID}}.Encode()
			link = page.String()
		}
		status, detail, first, last = &s.Status.Text, &link, &s.First, &s.Last
		if a := row.Association; a != nil {
			if len(a.Location) != 2 || a.Location[0] < -180 || a.Location[0] > 180 || a.Location[1] < -90 || a.Location[1] > 90 {
				return nil, invalid
			}
			lon, lat, keys = &a.Location[0], &a.Location[1], a.Keys
			for _, key := range keys {
				if !validPublishedSourceKey(key) {
					return nil, invalid
				}
			}
		}
	} else {
		if row.Tombstone != "merged" && row.Tombstone != "withdrawn" && row.Tombstone != "superseded" {
			return nil, invalid
		}
		successors = slices.Clone(row.Successors)
		if row.Merge != "" {
			successors = append(successors, row.Merge)
		}
		if row.Tombstone == "merged" && row.Merge == "" || row.Tombstone == "superseded" && len(successors) == 0 {
			return nil, invalid
		}
		for _, successor := range successors {
			if successor == row.ID || !publicEventID.MatchString(successor) {
				return nil, invalid
			}
		}
	}
	return []any{row.ID, row.Revision, row.Sequence, row.Updated, status, detail, first, last, lon, lat, keys, successors}, nil
}
