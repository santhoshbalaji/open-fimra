CREATE SCHEMA IF NOT EXISTS ref_admin;
REVOKE ALL ON SCHEMA ref_admin FROM PUBLIC;

CREATE TABLE IF NOT EXISTS ref_admin.builds (
    source_version text PRIMARY KEY,
    manifest jsonb NOT NULL,
    loaded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ref_admin.units (
    source_version text NOT NULL REFERENCES ref_admin.builds,
    level text NOT NULL CHECK (level IN ('state', 'district')),
    lgd_code integer NOT NULL CHECK (lgd_code > 0),
    name text NOT NULL CHECK (btrim(name) <> ''),
    state_lgd_code integer,
    geom public.geometry(MultiPolygon, 4326) NOT NULL,
    PRIMARY KEY (source_version, level, lgd_code),
    CHECK ((level = 'district') = (state_lgd_code IS NOT NULL)),
    CHECK (NOT public.ST_IsEmpty(geom) AND public.ST_IsValid(geom))
);

CREATE INDEX IF NOT EXISTS ref_admin_units_geom_idx ON ref_admin.units USING gist (geom);
REVOKE ALL ON ref_admin.builds, ref_admin.units FROM PUBLIC;

-- Tight bounding boxes and smaller polygons keep the historical point join
-- from repeatedly scanning or detoasting entire state and district shapes.
CREATE TABLE IF NOT EXISTS ref_admin.unit_parts (
    source_version text NOT NULL,
    level text NOT NULL,
    lgd_code integer NOT NULL,
    geom public.geometry(Geometry, 4326) NOT NULL,
    FOREIGN KEY (source_version, level, lgd_code) REFERENCES ref_admin.units ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ref_admin_unit_parts_geom_idx ON ref_admin.unit_parts USING gist (geom);
CREATE INDEX IF NOT EXISTS ref_admin_unit_parts_unit_idx ON ref_admin.unit_parts (source_version, level, lgd_code);
REVOKE ALL ON ref_admin.unit_parts FROM PUBLIC;

CREATE OR REPLACE FUNCTION ref_admin.has_version(version text)
RETURNS boolean
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (SELECT FROM ref_admin.builds b WHERE b.source_version = version)
$$;
REVOKE ALL ON FUNCTION ref_admin.has_version(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ref_admin.covering_unit(
    version text, unit_level text, parent_code integer, point public.geometry
)
RETURNS TABLE (lgd_code integer, name text)
LANGUAGE sql STABLE
AS $$
    SELECT u.lgd_code, u.name
    FROM (
        SELECT DISTINCT p.lgd_code FROM ref_admin.unit_parts p
        WHERE p.source_version = version AND p.level = unit_level AND public.ST_Covers(p.geom, point)
    ) candidates
    JOIN ref_admin.units u ON u.source_version = version AND u.level = unit_level
                          AND u.lgd_code = candidates.lgd_code
    WHERE u.state_lgd_code IS NOT DISTINCT FROM parent_code
    -- Test the original polygon on ties, since subdivision introduces seams.
    ORDER BY CASE WHEN count(*) OVER () > 1 THEN public.ST_Contains(u.geom, point) END DESC, u.lgd_code
    LIMIT 1
$$;
REVOKE ALL ON FUNCTION ref_admin.covering_unit(text, text, integer, public.geometry) FROM PUBLIC;

-- A single call per batch reuses the spatial join's executor across points.
CREATE OR REPLACE FUNCTION ref_admin.assign_point(
    version text, longitudes double precision[], latitudes double precision[]
)
RETURNS TABLE (ordinal bigint, state_lgd_code integer, state_name text, district_lgd_code integer, district_name text)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    WITH input AS MATERIALIZED (
        SELECT coordinates.ordinal,
               CASE WHEN lon BETWEEN -180 AND 180 AND lat BETWEEN -90 AND 90
                    THEN public.ST_SetSRID(public.ST_MakePoint(lon, lat), 4326)
               END AS point
        FROM unnest(longitudes, latitudes) WITH ORDINALITY coordinates(lon, lat, ordinal)
    )
    SELECT input.ordinal, s.lgd_code, s.name, d.lgd_code, d.name
    FROM input
    LEFT JOIN LATERAL ref_admin.covering_unit(version, 'state', NULL, input.point) s ON true
    LEFT JOIN LATERAL ref_admin.covering_unit(version, 'district', s.lgd_code, input.point) d ON true
$$;

REVOKE ALL ON FUNCTION ref_admin.assign_point(text, double precision[], double precision[]) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ref_admin.assign_point(
    version text, lon double precision, lat double precision
)
RETURNS TABLE (state_lgd_code integer, state_name text, district_lgd_code integer, district_name text)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p.state_lgd_code, p.state_name, p.district_lgd_code, p.district_name
    FROM ref_admin.assign_point(version, ARRAY[lon], ARRAY[lat]) p
    WHERE p.state_lgd_code IS NOT NULL
$$;

REVOKE ALL ON FUNCTION ref_admin.assign_point(text, double precision, double precision) FROM PUBLIC;
