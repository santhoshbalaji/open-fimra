-- +goose Up
SET LOCAL lock_timeout = '5s';

-- A place that is hot all year, such as a mine or a factory, is not a forest
-- fire. A hotspot with at least half its pixel on such places does not count,
-- even in tree cover. The list is an optional file on the host. An empty table
-- leaves the other rules alone.
CREATE TABLE detection_steady_heat (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    layer_version text NOT NULL CHECK (layer_version <> ''),
    PRIMARY KEY (detection_id, observed_at),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detection_enrichment ON DELETE CASCADE
);

CREATE TRIGGER publish_insert AFTER INSERT ON detection_steady_heat
    REFERENCING NEW TABLE AS after_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_fire_map_publish_days();
CREATE TRIGGER publish_delete AFTER DELETE ON detection_steady_heat
    REFERENCING OLD TABLE AS before_rows FOR EACH STATEMENT EXECUTE FUNCTION mark_fire_map_publish_days();

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TABLE detection_steady_heat;
