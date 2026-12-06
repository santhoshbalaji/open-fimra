-- +goose Up
SET LOCAL lock_timeout = '5s';

-- The constant default can be added without rewriting existing workspaces.
ALTER TABLE workspaces ADD COLUMN ingest_coverage_revision bigint NOT NULL DEFAULT 0;
CREATE SEQUENCE ingest_coverage_revision_seq OWNED BY workspaces.ingest_coverage_revision;

CREATE TABLE ingest_coverage_cache (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revisions bigint[] NOT NULL,
    shape bytea,
    west double precision,
    south double precision,
    east double precision,
    north double precision
);

-- +goose StatementBegin
CREATE FUNCTION set_ingest_coverage_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.ingest_coverage_revision := nextval('ingest_coverage_revision_seq');
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER ingest_coverage_insert BEFORE INSERT ON workspaces FOR EACH ROW
EXECUTE FUNCTION set_ingest_coverage_revision();

CREATE TRIGGER ingest_coverage_update BEFORE UPDATE OF boundary, settings ON workspaces FOR EACH ROW
WHEN (
    (workspace_matching_enabled(OLD.settings) OR workspace_matching_enabled(NEW.settings))
    AND (
        workspace_matching_enabled(OLD.settings) <> workspace_matching_enabled(NEW.settings)
        OR (OLD.settings->>'areaMarginMetres') IS DISTINCT FROM (NEW.settings->>'areaMarginMetres')
        OR OLD.boundary IS DISTINCT FROM NEW.boundary
    )
)
EXECUTE FUNCTION set_ingest_coverage_revision();

-- Read only the small revision values. Each insert or relevant update gets a
-- unique revision, and a deletion removes an entry. Existing workspaces start
-- with one zero each, which disappears when that workspace is changed or deleted.
-- +goose StatementBegin
CREATE FUNCTION ingest_coverage_revisions() RETURNS bigint[] LANGUAGE sql STABLE AS $$
    SELECT COALESCE(array_agg(ingest_coverage_revision ORDER BY ingest_coverage_revision), '{}'::bigint[])
    FROM workspaces;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION refresh_ingest_coverage_cache()
RETURNS TABLE (shape bytea, west double precision, south double precision, east double precision, north double precision)
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
    -- Take the workspace table lock before the advisory lock so TRUNCATE can
    -- also load coverage in its transaction. Ordinary workspace writes can proceed.
    LOCK TABLE workspaces IN ACCESS SHARE MODE;
    PERFORM pg_advisory_xact_lock(hashtext('open-fimra:ingest-coverage'));

    -- In READ COMMITTED this statement sees a refresh that committed while
    -- we waited for the lock, even across API processes.
    RETURN QUERY
        SELECT c.shape, c.west, c.south, c.east, c.north
        FROM ingest_coverage_cache c WHERE c.revisions = ingest_coverage_revisions();
    IF FOUND THEN
        RETURN;
    END IF;

    -- Compute the area once and read its revisions in the same snapshot. A
    -- concurrent workspace edit makes this result ineligible for later reads.
    RETURN QUERY
        WITH area AS MATERIALIZED (
            SELECT ST_Union(
                CASE WHEN COALESCE((settings->>'areaMarginMetres')::float8, 0) > 0
                     THEN ST_Buffer(boundary::geography, (settings->>'areaMarginMetres')::float8)::geometry
                     ELSE boundary END
            ) AS geom
            FROM workspaces
            WHERE NOT ST_IsEmpty(boundary) AND workspace_matching_enabled(settings)
        )
        INSERT INTO ingest_coverage_cache AS c (revisions, shape, west, south, east, north)
        SELECT ingest_coverage_revisions(), ST_AsEWKB(ST_Normalize(geom)),
               ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom)
        FROM area
        ON CONFLICT (singleton) DO UPDATE SET
            revisions = EXCLUDED.revisions, shape = EXCLUDED.shape,
            west = EXCLUDED.west, south = EXCLUDED.south, east = EXCLUDED.east, north = EXCLUDED.north
        RETURNING c.shape, c.west, c.south, c.east, c.north;
END;
$$;
-- +goose StatementEnd

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP TRIGGER ingest_coverage_update ON workspaces;
DROP TRIGGER ingest_coverage_insert ON workspaces;
DROP FUNCTION set_ingest_coverage_revision();
DROP FUNCTION refresh_ingest_coverage_cache();
DROP FUNCTION ingest_coverage_revisions();
DROP TABLE ingest_coverage_cache;
ALTER TABLE workspaces DROP COLUMN ingest_coverage_revision;
