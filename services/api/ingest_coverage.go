package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

type ingestCoverage struct {
	box   firms.Bounds
	shape []byte
}

// Connectors that need a rectangle fetch the envelope. The write step clips
// the results to the actual coverage geometry. An explicit box replaces the
// agency union and can be used before any workspaces exist.
func loadIngestCoverage(ctx context.Context, db rowQuerier) (ingestCoverage, error) {
	var coverage ingestCoverage
	box, err := configuredIngestBounds()
	if err != nil {
		return coverage, err
	}
	var bounds []float64
	if box != nil {
		bounds = []float64{box.West, box.South, box.East, box.North}
	}
	var west, south, east, north *float64
	err = db.QueryRow(ctx, `
		WITH area AS (
			SELECT CASE WHEN $1::float8[] IS NOT NULL
				THEN ST_MakeEnvelope(($1)[1], ($1)[2], ($1)[3], ($1)[4], 4326)
				ELSE (SELECT ST_Union(
				          CASE WHEN COALESCE((settings->>'areaMarginMetres')::float8, 0) > 0
				               THEN ST_Buffer(boundary::geography, (settings->>'areaMarginMetres')::float8)::geometry
				               ELSE boundary END) FROM workspaces
				      WHERE NOT ST_IsEmpty(boundary) AND workspace_matching_enabled(settings))
			END AS geom
		)
		SELECT ST_AsEWKB(ST_Normalize(geom)), ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom) FROM area
	`, bounds).Scan(&coverage.shape, &west, &south, &east, &north)
	if err != nil {
		return coverage, fmt.Errorf("read the installation coverage area: %w", err)
	}
	if west != nil {
		coverage.box = firms.Bounds{West: *west, South: *south, East: *east, North: *north}
	}
	return coverage, nil
}

func configuredIngestBounds() (*firms.Bounds, error) {
	raw := strings.TrimSpace(envOr("FIMRA_INGEST_BOUNDS", ""))
	if raw == "" {
		return nil, nil
	}
	fields := strings.Split(raw, ",")
	invalid := errors.New("FIMRA_INGEST_BOUNDS must be west,south,east,north in WGS 84 with positive width and height")
	if len(fields) != 4 {
		return nil, invalid
	}
	var coords [4]float64
	for i, field := range fields {
		v, err := strconv.ParseFloat(strings.TrimSpace(field), 64)
		if err != nil {
			return nil, invalid
		}
		coords[i] = v
	}
	w, s, e, n := coords[0], coords[1], coords[2], coords[3]
	if !(w >= -180 && w < e && e <= 180 && s >= -90 && s < n && n <= 90) {
		return nil, invalid
	}
	return &firms.Bounds{West: w, South: s, East: e, North: n}, nil
}

func coverageKey(shape []byte) []byte {
	if len(shape) == 0 {
		return nil
	}
	digest := sha256.Sum256(shape)
	return digest[:]
}
