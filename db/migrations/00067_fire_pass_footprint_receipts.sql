-- +goose NO TRANSACTION

-- +goose Up
-- Clear an invalid index if a previous concurrent build was interrupted.
DROP INDEX CONCURRENTLY IF EXISTS detection_enrichment_receipt_footprint_idx;
CREATE INDEX CONCURRENTLY detection_enrichment_receipt_footprint_idx
    ON detection_enrichment USING gist (generated_footprint, observed_at)
    WHERE generated_footprint IS NOT NULL;

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS detection_enrichment_receipt_footprint_idx;
