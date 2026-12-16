-- The workspace area check gives the geodesic answer through its planar
-- shortcuts. All shapes are made up.

\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
    mismatches integer;
    checked integer;
BEGIN
    INSERT INTO workspaces (slug, name, boundary, settings) VALUES
        -- A detailed outline, like a state boundary.
        ('area-detailed', 'Detailed area', ST_Multi(ST_Buffer(ST_SetSRID(ST_MakePoint(80, 20), 4326), 1.5, 256)),
         '{"areaMarginMetres": 5000}'),
        ('area-detailed-exact', 'Detailed area without margin',
         ST_Multi(ST_Buffer(ST_SetSRID(ST_MakePoint(80, 20), 4326), 1.5, 256)), '{"areaMarginMetres": 0}'),
        -- Long east-west edges, whose great circles bow about 1.7 km north
        -- of the straight edges at 30 degrees.
        ('area-long-edges', 'Long edges', ST_Multi(ST_MakeEnvelope(76, 26, 80, 30, 4326)), '{"areaMarginMetres": 0}'),
        ('area-long-edges-margin', 'Long edges with margin', ST_Multi(ST_MakeEnvelope(76, 26, 80, 30, 4326)),
         '{"areaMarginMetres": 500}'),
        ('area-none', 'No boundary', NULL, '{}');

    WITH points AS (
        -- A grid across each shape and its surroundings.
        SELECT ST_SetSRID(ST_MakePoint(x, y), 4326) AS geom
        FROM generate_series(77.9, 82.1, 0.0125) AS x, generate_series(17.9, 22.1, 0.05) AS y
        UNION ALL
        SELECT ST_SetSRID(ST_MakePoint(x, y), 4326)
        FROM generate_series(75.5, 80.5, 0.25) AS x, generate_series(25.5, 30.5, 0.25) AS y
        UNION ALL
        -- Across the bulge of the northern and southern edges.
        SELECT ST_SetSRID(ST_MakePoint(x, edge + offset_deg), 4326)
        FROM unnest(ARRAY[76.5, 77.5, 78, 78.5, 79.5]) AS x, unnest(ARRAY[26, 30]) AS edge,
             generate_series(-0.03, 0.03, 0.001) AS offset_deg
    ), checks AS (
        SELECT w.slug, detection_in_workspace(w, p.geom) AS fast,
               ST_DWithin(w.boundary::geography, p.geom::geography,
                          COALESCE((w.settings->>'areaMarginMetres')::float8, 0)) AS exact
        FROM workspaces w CROSS JOIN points p
        WHERE w.slug LIKE 'area-%'
    )
    SELECT count(*) FILTER (WHERE fast IS DISTINCT FROM exact), count(*) INTO mismatches, checked FROM checks;
    IF mismatches > 0 THEN
        RAISE EXCEPTION '% of % area checks differ from the geodesic test', mismatches, checked;
    END IF;

    -- The bulge case is exercised: a point inside the great circle but north
    -- of the straight edge.
    IF NOT (SELECT detection_in_workspace(w, ST_SetSRID(ST_MakePoint(78, 30.012), 4326))
            FROM workspaces w WHERE slug = 'area-long-edges') THEN
        RAISE EXCEPTION 'a point inside the great-circle edge was left out';
    END IF;
END $$;

ROLLBACK;
