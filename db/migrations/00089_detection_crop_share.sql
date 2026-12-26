-- +goose Up
SET LOCAL lock_timeout = '5s';

-- The part of a satellite pixel that is cropland, for the optional farmland
-- rule of the public map. Only VIIRS pixels that count through recorded forest
-- need it, because a pixel with half tree cover is never farmland. A missing
-- row means that the land is not known, and such a pixel stays on the map.
CREATE TABLE detection_crop_share (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    reference_version text NOT NULL CHECK (reference_version <> ''),
    footprint_version text NOT NULL,
    crop_share double precision NOT NULL CHECK (crop_share BETWEEN 0 AND 1),
    mapped_share double precision NOT NULL CHECK (mapped_share BETWEEN 0 AND 1),
    PRIMARY KEY (detection_id, observed_at),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detection_enrichment ON DELETE CASCADE
);
-- The publisher reads only the pixels that are mostly cropland.
CREATE INDEX detection_crop_share_crop_idx ON detection_crop_share (crop_share);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE detection_crop_share;
