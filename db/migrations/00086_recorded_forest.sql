-- +goose Up
SET LOCAL lock_timeout = '5s';

-- A hotspot counts when at least half of its pixel is tree cover, or lies on
-- recorded forest. This holds the second case, from an optional layer on the
-- host. An empty table leaves the tree-cover rule alone.
CREATE TABLE detection_recorded_forest (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    layer_version text NOT NULL CHECK (layer_version <> ''),
    PRIMARY KEY (detection_id, observed_at),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detection_enrichment ON DELETE CASCADE
);

CREATE TRIGGER publish_insert AFTER INSERT ON detection_recorded_forest
    REFERENCING NEW TABLE AS after_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_fire_map_publish_days();
CREATE TRIGGER publish_delete AFTER DELETE ON detection_recorded_forest
    REFERENCING OLD TABLE AS before_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_fire_map_publish_days();

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE detection_recorded_forest;
