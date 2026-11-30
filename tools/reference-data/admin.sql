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
    WITH input AS (
        SELECT CASE WHEN lon BETWEEN -180 AND 180 AND lat BETWEEN -90 AND 90
                    THEN public.ST_SetSRID(public.ST_MakePoint(lon, lat), 4326)
               END AS point
    )
    SELECT s.lgd_code, s.name, d.lgd_code, d.name
    FROM input
    CROSS JOIN LATERAL (
        SELECT u.lgd_code, u.name
        FROM ref_admin.units u
        WHERE u.source_version = version AND u.level = 'state' AND public.ST_Covers(u.geom, input.point)
        ORDER BY public.ST_Contains(u.geom, input.point) DESC, u.lgd_code
        LIMIT 1
    ) s
    LEFT JOIN LATERAL (
        SELECT u.lgd_code, u.name
        FROM ref_admin.units u
        WHERE u.source_version = version AND u.level = 'district' AND u.state_lgd_code = s.lgd_code
          AND public.ST_Covers(u.geom, input.point)
        ORDER BY public.ST_Contains(u.geom, input.point) DESC, u.lgd_code
        LIMIT 1
    ) d ON true
$$;

REVOKE ALL ON FUNCTION ref_admin.assign_point(text, double precision, double precision) FROM PUBLIC;
