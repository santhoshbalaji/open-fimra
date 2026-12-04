package main

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

type fireGranule struct {
	Key     string          `json:"object_key"`
	Start   time.Time       `json:"sensing_start"`
	End     time.Time       `json:"sensing_end"`
	GeoJSON json.RawMessage `json:"geojson,omitempty"`
	WKT     string          `json:"wkt,omitempty"`
	HasFire bool            `json:"has_fire"`
}

func storeFireGranules(ctx context.Context, tx pgx.Tx, run ingestRun, received time.Time) error {
	batch, err := json.Marshal(*run.granules)
	if err != nil {
		return fmt.Errorf("encode fire granule receipts: %w", err)
	}
	_, err = tx.Exec(ctx, `
		WITH receipts AS MATERIALIZED (
		    SELECT object_key, sensing_start, sensing_end, has_fire,
		           CASE WHEN wkt IS NOT NULL THEN ST_GeomFromText(wkt, 4326)
		                ELSE ST_SetSRID(ST_GeomFromGeoJSON(geojson), 4326) END AS footprint
		    FROM jsonb_to_recordset($1::jsonb) AS g(object_key text, sensing_start timestamptz,
		         sensing_end timestamptz, has_fire boolean, wkt text, geojson jsonb)
		)
		INSERT INTO fire_granule_receipts (source, product, object_key, sensing_start, sensing_end, footprint, has_fire, received_at)
		SELECT $2, $3, object_key, sensing_start, sensing_end, footprint, has_fire, $4
		FROM receipts
		WHERE GeometryType(footprint) IN ('POLYGON', 'MULTIPOLYGON') AND NOT ST_IsEmpty(footprint) AND ST_IsValid(footprint)
		ON CONFLICT DO NOTHING`, batch, run.Source, run.Product, received)
	if err != nil {
		return fmt.Errorf("store fire granule receipts: %w", err)
	}
	return nil
}
