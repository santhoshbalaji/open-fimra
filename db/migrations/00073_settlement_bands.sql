-- +goose Up
SET LOCAL lock_timeout = '5s';
-- Existing rows have a null band. Enforce the range on writes without scanning the archive.
ALTER TABLE detection_footprint_context
    ADD COLUMN settlement_band smallint,
    ADD CONSTRAINT detection_footprint_context_settlement_band_check CHECK (settlement_band BETWEEN 0 AND 4) NOT VALID;

-- +goose Down
SET LOCAL lock_timeout = '5s';
ALTER TABLE detection_footprint_context DROP COLUMN settlement_band;
