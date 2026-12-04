-- +goose Up
SET LOCAL lock_timeout = '5s';

ALTER TABLE fire_event_products ADD COLUMN meteosat jsonb
    CHECK (jsonb_typeof(meteosat) = 'object');

-- +goose Down
SET LOCAL lock_timeout = '5s';

ALTER TABLE fire_event_products DROP COLUMN meteosat;
