-- A geodesic distance to a detailed state boundary takes about 15 ms per
-- point, which made the feed health check slower than its job timeout. Most
-- points are either inside the boundary or far from it, and planar tests
-- answer those from cached indexes. Only points near the edge need the exact
-- geodesic test.
--
-- A boundary edge is a great circle in the geodesic test and a straight line
-- in the planar ones. Between its ends the great circle bows towards the pole
-- by at most the bulge of an east-west edge as wide as the boundary at its
-- highest latitude. Both shortcuts allow for that bulge, so they give the
-- geodesic answer.

-- +goose Up
-- +goose StatementBegin
CREATE FUNCTION boundary_bulge_metres(boundary geometry)
RETURNS float8 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN lat IS NULL THEN 0 ELSE (degrees(atan(tan(radians(lat))
               / cos(radians(LEAST(ST_XMax(boundary) - ST_XMin(boundary), 179) / 2)))) - lat) * 111700 END
    FROM (SELECT LEAST(GREATEST(abs(ST_YMin(boundary)), abs(ST_YMax(boundary))), 89) AS lat
          WHERE ST_YMax(boundary) IS NOT NULL
          UNION ALL SELECT NULL WHERE ST_YMax(boundary) IS NULL) l;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION detection_in_workspace(w workspaces, point geometry)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT CASE
        -- Inside the planar boundary is within the bulge of the geodesic one.
        WHEN COALESCE((w.settings->>'areaMarginMetres')::float8, 0) >= boundary_bulge_metres(w.boundary)
             AND ST_Intersects(w.boundary, point) THEN true
        -- Outside the boundary's box by more than the margin and the bulge.
        WHEN COALESCE((w.settings->>'areaMarginMetres')::float8, 0) >= 0 AND NOT (metres_box(point,
             COALESCE((w.settings->>'areaMarginMetres')::float8, 0) + boundary_bulge_metres(w.boundary) + 1)
             && w.boundary) THEN false
        ELSE ST_DWithin(w.boundary::geography, point::geography,
                        COALESCE((w.settings->>'areaMarginMetres')::float8, 0))
    END;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION detection_in_workspace(w workspaces, point geometry)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT ST_DWithin(w.boundary::geography, point::geography,
                      COALESCE((w.settings->>'areaMarginMetres')::float8, 0));
$$;
-- +goose StatementEnd

DROP FUNCTION boundary_bulge_metres(geometry);
