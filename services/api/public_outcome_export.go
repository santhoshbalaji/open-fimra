package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const outcomeSigningDomain = "open-fimra:agency-exchange:v1\x00"

var outcomeIssuerID = regexp.MustCompile("^[a-z][a-z0-9-]{0,39}$")

type outcomeRecord struct {
	EventID string `json:"event_id"`
	*publicOutcome
	Retracted bool `json:"retracted,omitempty"`
}

type outcomeSnapshot struct {
	Kind     string          `json:"kind"`
	Issuer   string          `json:"issuer"`
	Sequence int64           `json:"sequence"`
	IssuedAt int64           `json:"issued_at"`
	Reports  []outcomeRecord `json:"reports"`
}

type outcomeEnvelope struct {
	Version   int    `json:"version"`
	KeyID     string `json:"key_id"`
	Payload   []byte `json:"payload"`
	Signature []byte `json:"signature"`
}

func signOutcomeSnapshot(snapshot outcomeSnapshot, key ed25519.PrivateKey) ([]byte, error) {
	payload, err := json.Marshal(snapshot)
	if err != nil {
		return nil, err
	}
	fingerprint := sha256.Sum256(key.Public().(ed25519.PublicKey))
	return json.Marshal(outcomeEnvelope{Version: 1, KeyID: hex.EncodeToString(fingerprint[:]),
		Payload: payload, Signature: ed25519.Sign(key, append([]byte(outcomeSigningDomain), payload...))})
}

func readOutcomeSnapshot(ctx context.Context, db ingestDB, issuer string) (outcomeSnapshot, error) {
	snapshot := outcomeSnapshot{Kind: "event_outcomes", Issuer: issuer, Reports: []outcomeRecord{}}
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `UPDATE public_outcome_sharing SET sequence=sequence+1 RETURNING sequence`).
			Scan(&snapshot.Sequence); err != nil {
			return err
		}
		// Omission is also a retraction. Include the newest explicit retractions
		// within the same record budget as active reports.
		rows, err := tx.Query(ctx, `SELECT f.event_id, a.outcome, to_char(a.verified_on,'YYYY-MM-DD'), COALESCE(a.area_class,'')
			FROM source_feedback_event_outcomes f LEFT JOIN shareable_public_event_outcomes a USING (event_id)
			ORDER BY (a.outcome IS NULL), f.changed_at DESC, f.event_id LIMIT $1`, maxActiveOutcomes)
		if err != nil {
			return err
		}
		snapshot.Reports, err = pgx.AppendRows(snapshot.Reports, rows, func(row pgx.CollectableRow) (outcomeRecord, error) {
			var record outcomeRecord
			var outcome, day *string
			var area string
			if err := row.Scan(&record.EventID, &outcome, &day, &area); err != nil {
				return record, err
			}
			if outcome == nil {
				record.Retracted = true
			} else {
				record.publicOutcome = &publicOutcome{Outcome: *outcome, VerifiedOn: *day, AreaClass: area}
			}
			return record, nil
		})
		snapshot.IssuedAt = time.Now().Unix()
		return err
	})
	return snapshot, err
}

func outcomeSigningKey(path string) (ed25519.PrivateKey, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !stat.Mode().IsRegular() || stat.Mode().Perm()&0077 != 0 {
		return nil, errors.New("outcome signing key must be a private regular file (mode 0600)")
	}
	data, err := io.ReadAll(io.LimitReader(file, 128))
	if err != nil {
		return nil, err
	}
	seed, err := base64.StdEncoding.Strict().DecodeString(strings.TrimSpace(string(data)))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("invalid Ed25519 outcome signing seed")
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

func outcomeKeygen(path string) error {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	err = errors.Join(func() error {
		if _, err := fmt.Fprintln(file, base64.StdEncoding.EncodeToString(key.Seed())); err != nil {
			return err
		}
		return file.Sync()
	}(), file.Close())
	if err != nil {
		_ = os.Remove(path)
		return err
	}
	fmt.Println(base64.StdEncoding.EncodeToString(pub))
	return nil
}

func outcomeExportCommand(ctx context.Context, cfg config, args []string) error {
	flags := flag.NewFlagSet("public-outcomes", flag.ContinueOnError)
	path := flags.String("key", "", "private signing key file")
	issuer := flags.String("issuer", "", "installation ID agreed with the Fire Map operator")
	output := flags.String("output", "", "destination for the static signed JSON file")
	generate := flags.Bool("generate-key", false, "create a new signing key and print its public key")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *path == "" {
		return errors.New("public-outcomes requires -key and takes no positional arguments")
	}
	if *generate {
		if *issuer != "" || *output != "" {
			return errors.New("use -generate-key with -key only")
		}
		return outcomeKeygen(*path)
	}
	if !outcomeIssuerID.MatchString(*issuer) || *output == "" {
		return errors.New("public-outcomes requires -issuer and -output")
	}
	key, err := outcomeSigningKey(*path)
	if err != nil {
		return err
	}
	keyFile, err := os.Stat(*path)
	if err != nil {
		return err
	}
	if target, err := os.Stat(*output); err == nil && os.SameFile(keyFile, target) {
		return errors.New("outcome output and signing key must be different files")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	pool, err := openPool(ctx, cfg.databaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	// Serialize the sequence allocation and rename across command invocations.
	// The command owns this short-lived pool and closes the session on return.
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(hashtext('open-fimra:public-outcome-export'))`); err != nil {
		return err
	}
	snapshot, err := readOutcomeSnapshot(ctx, conn, *issuer)
	if err != nil {
		return err
	}
	data, err := signOutcomeSnapshot(snapshot, key)
	if err != nil {
		return err
	}
	return writeOutcomeFeed(*output, data)
}

func writeOutcomeFeed(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".outcomes-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = errors.Join(func() error {
		if _, err := file.Write(append(data, '\n')); err != nil {
			return err
		}
		if err := file.Chmod(0644); err != nil {
			return err
		}
		return file.Sync()
	}(), file.Close())
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
