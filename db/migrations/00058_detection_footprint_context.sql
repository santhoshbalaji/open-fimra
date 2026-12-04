-- +goose Up
SET LOCAL lock_timeout = '5s';

CREATE TABLE detection_footprint_context (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    reference_version text NOT NULL CHECK (reference_version <> ''),
    footprint_version text NOT NULL,
    elevation_min_m integer,
    elevation_mean_m double precision,
    elevation_max_m integer,
    slope_mean_deg double precision CHECK (slope_mean_deg BETWEEN 0 AND 90),
    slope_max_deg double precision CHECK (slope_max_deg BETWEEN slope_mean_deg AND 90),
    aspect_deg double precision CHECK (aspect_deg >= 0 AND aspect_deg < 360),
    flat boolean,
    elevation_coverage double precision NOT NULL CHECK (elevation_coverage BETWEEN 0 AND 1),
    slope_coverage double precision NOT NULL CHECK (slope_coverage BETWEEN 0 AND 1),
    land_cover_shares jsonb NOT NULL CHECK (jsonb_typeof(land_cover_shares) = 'object'),
    fixed_heat_distance_m double precision CHECK (fixed_heat_distance_m >= 0),
    fixed_heat_detector_version text,
    fixed_heat_catalog_sha256 bytea NOT NULL CHECK (octet_length(fixed_heat_catalog_sha256) = 32),
    PRIMARY KEY (detection_id, observed_at, reference_version),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detection_enrichment ON DELETE CASCADE,
    CHECK (elevation_mean_m BETWEEN elevation_min_m AND elevation_max_m),
    CHECK (aspect_deg IS NULL OR flat = false),
    CHECK ((fixed_heat_distance_m IS NULL) = (fixed_heat_detector_version IS NULL))
);

-- Live work is independent of the archive cursor. A footprint that becomes
-- ready late is queued even if its detection ID is behind that cursor.
CREATE TABLE detection_footprint_context_pending (
    detection_id bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    PRIMARY KEY (detection_id, observed_at),
    FOREIGN KEY (detection_id, observed_at) REFERENCES detection_enrichment ON DELETE CASCADE
);

-- +goose StatementBegin
CREATE FUNCTION queue_detection_footprint_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT'
       OR (NEW.generated_footprint, NEW.footprint_version) IS DISTINCT FROM
          (OLD.generated_footprint, OLD.footprint_version) THEN
        INSERT INTO detection_footprint_context_pending (detection_id, observed_at)
        VALUES (NEW.detection_id, NEW.observed_at)
        ON CONFLICT (detection_id, observed_at) DO UPDATE SET observed_at = EXCLUDED.observed_at;
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER detection_enrichment_queue_context
    AFTER INSERT OR UPDATE OF generated_footprint, footprint_version ON detection_enrichment
    FOR EACH ROW WHEN (NEW.generated_footprint IS NOT NULL)
    EXECUTE FUNCTION queue_detection_footprint_context();

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TRIGGER detection_enrichment_queue_context ON detection_enrichment;
DROP FUNCTION queue_detection_footprint_context();
DROP TABLE detection_footprint_context_pending, detection_footprint_context;
