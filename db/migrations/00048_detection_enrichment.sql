-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE fire_map_thresholds (
    version text PRIMARY KEY CHECK (version <> ''),
    reference_version text NOT NULL,
    share_method_version text NOT NULL,
    tree_cover_threshold double precision NOT NULL CHECK (tree_cover_threshold > 0 AND tree_cover_threshold <= 100)
);

CREATE TABLE fire_map_threshold_setting (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version text NOT NULL REFERENCES fire_map_thresholds
);

CREATE TABLE detection_enrichment (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    generated_footprint geometry(MultiPolygon, 4326),
    footprint_method text,
    footprint_version text,
    tree_cover_share double precision CHECK (tree_cover_share BETWEEN 0 AND 100),
    reference_version text,
    share_method_version text,
    in_tree_cover boolean,
    threshold_version text REFERENCES fire_map_thresholds,
    PRIMARY KEY (detection_id, observed_at),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detections ON DELETE CASCADE,
    CHECK ((footprint_method IS NULL) = (footprint_version IS NULL)),
    CHECK ((generated_footprint IS NOT NULL) = COALESCE(footprint_method <> 'lsasaf-native', false)),
    CHECK ((reference_version IS NULL) = (share_method_version IS NULL)),
    CHECK (reference_version IS NOT NULL OR tree_cover_share IS NULL),
    CHECK ((in_tree_cover IS NOT NULL) = (threshold_version IS NOT NULL AND tree_cover_share IS NOT NULL))
);

CREATE INDEX detection_enrichment_footprint_pending
    ON detection_enrichment (detection_id, observed_at) WHERE footprint_method IS NULL;
CREATE INDEX detection_enrichment_share_work ON detection_enrichment (
    COALESCE(reference_version, ''), COALESCE(share_method_version, ''), COALESCE(threshold_version, ''),
    detection_id, observed_at
) WHERE footprint_method IS NOT NULL;
CREATE INDEX detection_enrichment_observed_at ON detection_enrichment (observed_at);

CREATE TABLE detection_enrichment_bootstrap (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    through_id bigint NOT NULL DEFAULT 0,
    last_id bigint NOT NULL DEFAULT 0,
    last_observed_at timestamptz NOT NULL DEFAULT '1970-01-01 00:00:00+00',
    complete boolean NOT NULL DEFAULT false
);

-- Capture new keys even if a transaction commits out of identity sequence order.
-- Existing rows are queued separately in bounded batches.
-- +goose StatementBegin
CREATE FUNCTION uses_satellite_footprint(source text, instrument text, product text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT source IN ('lsasaf', 'cdse', 'noaa_nodd', 'nodd')
        OR COALESCE(upper(instrument) IN ('VIIRS', 'MODIS', 'SLSTR', 'SEVIRI'), false)
        OR (source = 'firms' AND split_part(product, '_', 1) IN ('VIIRS', 'MODIS'))
$$;

CREATE FUNCTION queue_detection_enrichment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO detection_enrichment (detection_id, observed_at) VALUES (NEW.id, NEW.observed_at);
    RETURN NEW;
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER detections_queue_enrichment AFTER INSERT ON detections
    FOR EACH ROW WHEN (NEW.workspace_id IS NULL AND uses_satellite_footprint(NEW.source, NEW.instrument, NEW.product))
    EXECUTE FUNCTION queue_detection_enrichment();

INSERT INTO detection_enrichment_bootstrap (through_id)
SELECT COALESCE(max(id), 0) FROM detections;

CREATE TABLE fixed_heat_sites (
    grid_x integer NOT NULL,
    grid_y integer NOT NULL,
    geom geometry(Point, 4326) NOT NULL,
    reference_version text NOT NULL,
    share_method_version text NOT NULL,
    detector_version text NOT NULL,
    evidence jsonb NOT NULL,
    active boolean NOT NULL DEFAULT true,
    review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'confirmed', 'rejected')),
    PRIMARY KEY (grid_x, grid_y)
);

-- A 500 m cell in the world cylindrical equal-area projection.
-- +goose StatementBegin
CREATE FUNCTION fixed_heat_cell(point geometry) RETURNS integer[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT ARRAY[floor(ST_X(p) / 500)::integer, floor(ST_Y(p) / 500)::integer]
    FROM (SELECT ST_Transform(point, 6933) AS p OFFSET 0) projected
$$;
-- +goose StatementEnd

-- The native SEVIRI footprint is held only once. A pending or rejected site
-- never classifies a detection. Reviewing a site takes effect immediately.
CREATE VIEW shared_detection_enrichment AS
SELECT e.detection_id, e.observed_at,
       COALESCE(e.generated_footprint, ST_Multi(f.footprint)) AS footprint,
       e.footprint_method, e.footprint_version, e.tree_cover_share,
       e.reference_version, e.share_method_version,
       CASE WHEN e.threshold_version = t.version THEN e.in_tree_cover END AS in_tree_cover,
       CASE WHEN e.threshold_version = t.version THEN e.threshold_version END AS threshold_version,
       (s.grid_x IS NOT NULL) AS fixed_heat_source,
       CASE WHEN s.grid_x IS NOT NULL THEN 'Confirmed persistent low-tree-cover site' END AS fixed_heat_source_reason
FROM detection_enrichment e
JOIN detections d ON (d.id, d.observed_at) = (e.detection_id, e.observed_at)
LEFT JOIN lsasaf_footprints f ON (f.detection_id, f.slot) = (e.detection_id, e.observed_at)
LEFT JOIN fire_map_threshold_setting t ON true
LEFT JOIN fixed_heat_sites s ON s.active AND s.review_status = 'confirmed'
    AND (s.reference_version, s.share_method_version) = (e.reference_version, e.share_method_version)
    AND e.footprint_method <> 'lsasaf-native'
    AND e.tree_cover_share <= (s.evidence->>'max_tree_cover_share')::double precision
    AND ARRAY[s.grid_x, s.grid_y] = fixed_heat_cell(d.geom);

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP VIEW shared_detection_enrichment;
DROP TRIGGER detections_queue_enrichment ON detections;
DROP FUNCTION queue_detection_enrichment(), uses_satellite_footprint(text, text, text), fixed_heat_cell(geometry);
DROP TABLE fixed_heat_sites, detection_enrichment_bootstrap, detection_enrichment, fire_map_threshold_setting, fire_map_thresholds;
