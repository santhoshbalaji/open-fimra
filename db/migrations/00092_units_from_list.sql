-- Start from a list of units. The state and its districts come from the public
-- Fire Map's list of places: names and codes only, never shapes. Each unit lists
-- the districts it covers. A hotspot from the Fire Map carries its district, so
-- it reaches a unit without any map file. A level that gets a map later is
-- matched by its shapes again.

-- +goose Up
CREATE TABLE workspace_districts (
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    code text NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{1,20}$'),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    PRIMARY KEY (workspace_id, code)
);

CREATE TABLE unit_districts (
    workspace_id uuid NOT NULL,
    hierarchy_id uuid NOT NULL REFERENCES hierarchies (id) ON DELETE CASCADE,
    unit_path ltree NOT NULL,
    district_code text NOT NULL,
    PRIMARY KEY (hierarchy_id, unit_path, district_code),
    FOREIGN KEY (workspace_id, district_code) REFERENCES workspace_districts (workspace_id, code) ON DELETE CASCADE
);
CREATE INDEX unit_districts_district_idx ON unit_districts (hierarchy_id, district_code);

-- The state and district of a detection, from the Fire Map or from the person
-- who entered an official message. Keyed by the connector's own key, so a
-- department's own NASA key and the Fire Map find the same place.
CREATE TABLE detection_places (
    source_key text PRIMARY KEY,
    state_code text NOT NULL,
    district_code text,
    observed_at timestamptz NOT NULL
);
CREATE INDEX detection_places_observed_idx ON detection_places (observed_at);

-- What the app shows: how old the newest Fire Map data is, and when it was last read.
ALTER TABLE agency_public_feed ADD COLUMN map_as_of timestamptz,
    ADD COLUMN checked_at timestamptz,
    ADD COLUMN failed_at timestamptz;

-- One switch for an office without internet. Off stops every request to the Fire Map.
CREATE TABLE install_public_feed (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    enabled boolean NOT NULL,
    changed_by text NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE detection_matches DROP CONSTRAINT detection_matches_triage_reason_check,
    ADD CONSTRAINT detection_matches_triage_reason_check
        CHECK (triage_reason IN ('shared_boundary', 'overlapping_units', 'no_unit', 'shared_district'));

ALTER TABLE workspace_setup_steps DROP CONSTRAINT workspace_setup_steps_step_check,
    ADD CONSTRAINT workspace_setup_steps_step_check CHECK (step IN (
        'mode', 'workspace', 'hierarchy', 'layers', 'firms', 'forms', 'invitations', 'units', 'people'));


-- +goose StatementBegin
CREATE OR REPLACE FUNCTION classify_detection_at(workspace uuid, detection bigint, observed timestamptz, point geometry,
                                   draft_version uuid, effective_at timestamptz)
RETURNS SETOF detection_matches LANGUAGE sql STABLE AS $$
WITH draft AS (
    SELECT v.id, l.id AS layer_id, l.hierarchy_id, (v.import_settings->>'depth')::smallint AS depth
    FROM layer_versions v JOIN layers l ON l.id = v.layer_id
    WHERE v.id = draft_version AND l.workspace_id = workspace AND v.status = 'draft'
),
valid_units AS NOT MATERIALIZED (
    SELECT u.* FROM units u JOIN hierarchies h ON h.id = u.hierarchy_id
    WHERE h.workspace_id = workspace AND
          CASE WHEN effective_at IS NULL THEN u.valid_to IS NULL
               ELSE u.valid_from <= effective_at AND (u.valid_to IS NULL OR effective_at < u.valid_to) END
),
selected_layers AS (
    SELECT l.role, l.slug, l.name, v.id,
           CASE WHEN effective_at IS NULL OR v.overlay_from <= effective_at THEN v.overlay_kind END AS overlay_kind
    FROM layers l JOIN layer_versions v ON v.layer_id = l.id
    WHERE l.workspace_id = workspace AND (l.role IN ('forest', 'exclusion') OR
          (v.overlay_kind IS NOT NULL AND (effective_at IS NULL OR v.overlay_from <= effective_at)))
      AND (v.id IN (SELECT id FROM draft) OR (
          l.id NOT IN (SELECT layer_id FROM draft) AND
          CASE WHEN effective_at IS NULL THEN v.status = 'published'
               ELSE COALESCE(v.effective_from, v.published_at) <= effective_at
                    AND (v.retired_at IS NULL OR effective_at < v.retired_at) END
      ))
),
place AS MATERIALIZED (
    SELECT p.state_code, p.district_code
    FROM detections d JOIN detection_places p ON p.source_key = d.source_key
    WHERE d.id = detection AND d.observed_at = observed
),
-- Until the state boundary is published, a workspace with a state code takes
-- the hotspots the Fire Map placed in its state, and units come from their
-- district lists.
listed AS MATERIALIZED (
    SELECT s.hierarchy_id, w.settings->>'stateCode' AS state_code
    FROM workspaces w JOIN workspace_setup s ON s.workspace_id = w.id
    WHERE w.id = workspace AND w.settings ? 'stateCode' AND NOT EXISTS (
        SELECT 1 FROM units u WHERE u.hierarchy_id = s.hierarchy_id AND u.depth = 0 AND u.geom IS NOT NULL)
),
candidate AS (
    SELECT COALESCE((w.settings->>'nearEdgeMetres')::float8, 0) AS near_m, point AS geom
    FROM workspaces w
    WHERE w.id = workspace AND (
        CASE WHEN EXISTS (SELECT 1 FROM listed) THEN CASE
            WHEN EXISTS (SELECT 1 FROM place) THEN EXISTS (SELECT 1 FROM place JOIN listed USING (state_code))
            -- Without a place, only the department's own tree cover map can decide.
            ELSE EXISTS (SELECT 1 FROM selected_layers WHERE role = 'forest') AND detection_in_workspace(w, point) END
        WHEN effective_at IS NOT NULL AND EXISTS (
            SELECT 1 FROM workspace_setup s JOIN units u ON u.hierarchy_id = s.hierarchy_id
            WHERE s.workspace_id = w.id AND u.depth = 0 AND u.geom IS NOT NULL
        ) THEN EXISTS (
            SELECT 1 FROM workspace_setup s JOIN valid_units root ON root.hierarchy_id = s.hierarchy_id
            WHERE s.workspace_id = w.id AND root.depth = 0 AND ST_DWithin(
                root.geom::geography, point::geography, COALESCE((w.settings->>'areaMarginMetres')::float8, 0))
        ) ELSE detection_in_workspace(w, point) END
    )
),
classified AS (
    SELECT c.*,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
            WHERE p.role = 'exclusion' AND ST_Covers(f.geom, c.geom)
          ) THEN 'fixed_heat_source'
          WHEN forest.covers THEN 'inside'
          -- The Fire Map sends only hotspots in tree cover. The department's
          -- own tree cover map, once published, decides instead.
          WHEN EXISTS (SELECT 1 FROM place) AND NOT EXISTS (SELECT 1 FROM selected_layers WHERE role = 'forest') THEN 'inside'
          WHEN EXISTS (
            SELECT 1 FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
            WHERE p.role = 'forest' AND f.geom && metres_box(c.geom, c.near_m)
              AND ST_DWithin(f.geom::geography, c.geom::geography, c.near_m)
          ) THEN 'near_edge'
          ELSE 'outside'
        END AS forest_class,
        CASE WHEN forest.covers THEN forest.id END AS forest_feature_id,
        forest.distance_m
    FROM candidate c
    -- The covering feature with the lowest ID, or else the nearest feature
    -- with ties broken by ID. The index finds a few candidates by flat
    -- distance; the nearest of them bounds the box searched for the exact
    -- geodesic answer, so the result is the same as measuring every feature.
    LEFT JOIN LATERAL (
        SELECT f.id, true AS covers, 0::float8 AS distance_m
        FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
        WHERE p.role = 'forest' AND NOT ST_IsEmpty(f.geom) AND ST_Covers(f.geom, c.geom)
        ORDER BY f.id
        LIMIT 1
    ) covering ON true
    LEFT JOIN LATERAL (
        SELECT min(ST_Distance(n.geom::geography, c.geom::geography)) AS bound_m
        FROM (
            SELECT f.geom
            FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
            WHERE covering.id IS NULL AND p.role = 'forest' AND NOT ST_IsEmpty(f.geom)
            ORDER BY f.geom <-> c.geom
            LIMIT 8
        ) n
    ) nearby ON true
    LEFT JOIN LATERAL (
        SELECT f.id, false AS covers, ST_Distance(f.geom::geography, c.geom::geography) AS distance_m
        FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
        WHERE covering.id IS NULL AND p.role = 'forest' AND NOT ST_IsEmpty(f.geom)
          AND f.geom && metres_box(c.geom, nearby.bound_m)
        ORDER BY distance_m, f.id
        LIMIT 1
    ) nearest ON true
    CROSS JOIN LATERAL (
        SELECT COALESCE(covering.id, nearest.id) AS id, covering.id IS NOT NULL AS covers,
               COALESCE(covering.distance_m, nearest.distance_m) AS distance_m
    ) forest
)
SELECT workspace, detection, observed, c.forest_class,
    c.distance_m::real, c.forest_feature_id, COALESCE(units.paths, '{}'), units.snapshot,
    '{}'::jsonb,
    triage.reason, versions.ids, NULL::timestamptz, COALESCE(units.paths_by_hierarchy, '{}'),
    units.beat_paths,
    jsonb_build_object('hierarchy', units.snapshot, 'layerVersionIds', versions.ids,
                       'overlays', overlays.matches, 'forestClass', c.forest_class,
                       'forestFeatureId', c.forest_feature_id, 'triageReason', triage.reason)
    || CASE WHEN units.listed THEN jsonb_build_object('unitsFrom', 'districts',
           'districtCode', (SELECT district_code FROM place)) ELSE '{}' END
FROM classified c
CROSS JOIN LATERAL (
    WITH geometric AS (
        SELECT u.hierarchy_id, u.path, u.depth, u.code, u.name, l.slug, l.optional,
               ST_Contains(u.geom, c.geom) AS interior
        FROM valid_units u
        JOIN hierarchy_levels l ON l.hierarchy_id = u.hierarchy_id AND l.depth = u.depth
        WHERE ST_Covers(u.geom, c.geom)
          AND NOT EXISTS (SELECT 1 FROM draft d WHERE d.hierarchy_id = u.hierarchy_id AND d.depth = u.depth)
        UNION ALL
        SELECT d.hierarchy_id, u.path, u.depth, u.code, u.name, l.slug, l.optional, ST_Contains(u.geom, c.geom)
        FROM draft d JOIN draft_units u ON u.layer_version_id = d.id
        JOIN hierarchy_levels l ON l.hierarchy_id = d.hierarchy_id AND l.depth = u.depth
        WHERE u.path IS NOT NULL AND ST_Covers(u.geom, c.geom)
    ),
    -- A unit without a shape covers the districts listed for it or for any
    -- unit below it. The state covers all of them.
    listed_units AS (
        SELECT u.hierarchy_id, u.path, u.depth, u.code, u.name, l.slug, l.optional, false AS interior
        FROM listed s CROSS JOIN place p
        JOIN valid_units u ON u.hierarchy_id = s.hierarchy_id AND u.geom IS NULL
        JOIN hierarchy_levels l ON l.hierarchy_id = u.hierarchy_id AND l.depth = u.depth
        WHERE NOT EXISTS (SELECT 1 FROM geometric g WHERE g.depth > 0)
          AND (u.depth = 0 OR EXISTS (
              SELECT 1 FROM unit_districts x WHERE x.hierarchy_id = u.hierarchy_id
                AND x.district_code = p.district_code AND x.unit_path <@ u.path))
    ),
    branching AS (
        SELECT p.hierarchy_id, p.path, p.depth, count(k.path) AS children
        FROM listed_units p LEFT JOIN listed_units k ON subpath(k.path, 0, nlevel(k.path) - 1) = p.path
        GROUP BY p.hierarchy_id, p.path, p.depth
    ),
    -- Go down while one unit below matches. Where several match, the case
    -- waits at their common parent. A district no unit lists stays with the
    -- state, as a case that needs a unit when the state has units below it.
    route AS (
        SELECT b.hierarchy_id, b.path, b.children > 1 AS shared,
               b.depth = 0 AND b.children = 0 AND EXISTS (
                   SELECT 1 FROM valid_units u WHERE u.hierarchy_id = b.hierarchy_id AND u.depth > 0) AS unplaced
        FROM branching b
        ORDER BY b.children > 1 DESC, CASE WHEN b.children > 1 THEN b.depth END, b.depth DESC, b.path
        LIMIT 1
    ),
    covering AS (
        SELECT g.*, false AS candidate FROM geometric g
        UNION ALL
        SELECT l.*, NOT l.path @> r.path FROM listed_units l CROSS JOIN route r
        WHERE l.path @> r.path OR (r.shared AND subpath(l.path, 0, nlevel(l.path) - 1) = r.path)
    ),
    -- Choose the first deepest path as the representative line. Prefer
    -- its ancestors when there is more than one unit at a level.
    representative AS (
        SELECT DISTINCT ON (hierarchy_id) hierarchy_id, path
        FROM covering WHERE NOT candidate ORDER BY hierarchy_id, depth DESC, path
    ),
    levels AS (
        SELECT DISTINCT ON (u.hierarchy_id, u.slug) u.hierarchy_id, u.slug, u.code, u.name
        FROM covering u JOIN representative r USING (hierarchy_id)
        WHERE NOT u.candidate AND (NOT u.optional OR u.path @> r.path)
        ORDER BY u.hierarchy_id, u.slug, (u.path @> r.path) DESC, u.path
    )
    SELECT
        (SELECT array_agg(DISTINCT path ORDER BY path) FROM covering) AS paths,
        (SELECT count(*) FROM covering WHERE slug = 'beat') AS beats,
        (SELECT count(*) FROM covering WHERE slug = 'beat' AND interior) AS interior_beats,
        (SELECT jsonb_object_agg(hierarchy_id, paths) FROM (
            SELECT hierarchy_id, array_agg(path ORDER BY path) AS paths
            FROM covering GROUP BY hierarchy_id
        ) paths_per_hierarchy) AS paths_by_hierarchy,
        COALESCE((SELECT jsonb_build_object(hierarchy_id, jsonb_build_array(path)) FROM route),
            (SELECT jsonb_object_agg(hierarchy_id, paths) FROM (
            SELECT hierarchy_id, array_agg(path ORDER BY path) AS paths
            FROM covering WHERE slug = 'beat' GROUP BY hierarchy_id
        ) beats_per_hierarchy), '{}') AS beat_paths,
        EXISTS (SELECT 1 FROM route) AS listed,
        COALESCE((SELECT shared FROM route), false) AS shared,
        COALESCE((SELECT unplaced FROM route), false) AS unplaced,
        COALESCE((SELECT jsonb_object_agg(h.slug, COALESCE((
            SELECT jsonb_object_agg(l.slug, jsonb_build_object('code', l.code, 'name', l.name))
            FROM levels l WHERE l.hierarchy_id = h.id
        ), '{}')) FROM hierarchies h WHERE h.workspace_id = workspace), '{}') AS snapshot
) units
CROSS JOIN LATERAL (
    SELECT CASE WHEN c.forest_class IN ('inside', 'near_edge') THEN
        CASE WHEN units.listed THEN CASE WHEN units.shared THEN 'shared_district' WHEN units.unplaced THEN 'no_unit' END
             WHEN units.beats = 0 THEN 'no_unit'
             WHEN units.interior_beats >= 2 THEN 'overlapping_units'
             WHEN units.beats >= 2 THEN 'shared_boundary' END
    END AS reason
) triage
CROSS JOIN LATERAL (
    SELECT ARRAY(
        SELECT id FROM selected_layers
        UNION
        SELECT u.layer_version_id FROM valid_units u
        WHERE u.layer_version_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM draft d WHERE d.hierarchy_id = u.hierarchy_id AND d.depth = u.depth)
        UNION
        SELECT id FROM draft WHERE hierarchy_id IS NOT NULL
        ORDER BY 1
    ) AS ids
) versions
CROSS JOIN LATERAL (
    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'kind', p.overlay_kind, 'layer', p.slug, 'versionId', p.id, 'featureId', f.id::text,
        'code', f.code, 'name', COALESCE(NULLIF(f.name, ''), NULLIF(f.code, ''), p.name),
        'zone', CASE WHEN p.overlay_kind = 'protected_area' AND lower(btrim(f.attributes->>'zone')) IN ('core', 'buffer')
                    THEN lower(btrim(f.attributes->>'zone')) END
    )) ORDER BY p.slug, f.id), '[]') AS matches
    FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
    WHERE p.overlay_kind IS NOT NULL AND ST_Covers(f.geom, c.geom)
) overlays;
$$;
-- +goose StatementEnd


-- +goose StatementBegin
CREATE OR REPLACE FUNCTION alert_route(m detection_matches)
RETURNS TABLE(queue text, hierarchy_id uuid, unit_path ltree)
LANGUAGE sql STABLE AS $$
    SELECT route.queue, CASE WHEN route.queue <> 'triage' THEN beat.hierarchy_id END,
           CASE WHEN route.queue <> 'triage' THEN beat.path END
    FROM workspaces w
    LEFT JOIN LATERAL (
        -- A unit chosen from district lists can be at any level. A case that
        -- needs a unit has none; its match keeps the unit that covers all its
        -- choices, whose officers see it.
        SELECT h.id AS hierarchy_id, p.path::ltree AS path
        FROM hierarchies h LEFT JOIN hierarchy_levels l ON l.hierarchy_id = h.id AND l.slug = 'beat'
        CROSS JOIN LATERAL jsonb_array_elements_text(m.beat_paths -> h.id::text) p(path)
        WHERE h.workspace_id = w.id AND CASE WHEN m.boundary_snapshot->>'unitsFrom' = 'districts' THEN true
            ELSE m.triage_reason IS NULL AND l.depth IS NOT NULL END
        ORDER BY l.depth DESC NULLS LAST, h.id, p.path LIMIT 1
    ) beat ON true
    CROSS JOIN LATERAL (
        SELECT CASE WHEN m.triage_reason IS NOT NULL OR beat.path IS NULL THEN 'triage'
                    WHEN m.forest_class = 'near_edge' AND w.review_near_edge THEN 'edge_review'
                    ELSE 'unit' END AS queue
    ) route
    WHERE w.id = m.workspace_id AND m.forest_class IN ('inside', 'near_edge');
$$;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION classify_detection_at(workspace uuid, detection bigint, observed timestamptz, point geometry,
                                   draft_version uuid, effective_at timestamptz)
RETURNS SETOF detection_matches LANGUAGE sql STABLE AS $$
WITH draft AS (
    SELECT v.id, l.id AS layer_id, l.hierarchy_id, (v.import_settings->>'depth')::smallint AS depth
    FROM layer_versions v JOIN layers l ON l.id = v.layer_id
    WHERE v.id = draft_version AND l.workspace_id = workspace AND v.status = 'draft'
),
valid_units AS NOT MATERIALIZED (
    SELECT u.* FROM units u JOIN hierarchies h ON h.id = u.hierarchy_id
    WHERE h.workspace_id = workspace AND
          CASE WHEN effective_at IS NULL THEN u.valid_to IS NULL
               ELSE u.valid_from <= effective_at AND (u.valid_to IS NULL OR effective_at < u.valid_to) END
),
selected_layers AS (
    SELECT l.role, l.slug, l.name, v.id,
           CASE WHEN effective_at IS NULL OR v.overlay_from <= effective_at THEN v.overlay_kind END AS overlay_kind
    FROM layers l JOIN layer_versions v ON v.layer_id = l.id
    WHERE l.workspace_id = workspace AND (l.role IN ('forest', 'exclusion') OR
          (v.overlay_kind IS NOT NULL AND (effective_at IS NULL OR v.overlay_from <= effective_at)))
      AND (v.id IN (SELECT id FROM draft) OR (
          l.id NOT IN (SELECT layer_id FROM draft) AND
          CASE WHEN effective_at IS NULL THEN v.status = 'published'
               ELSE COALESCE(v.effective_from, v.published_at) <= effective_at
                    AND (v.retired_at IS NULL OR effective_at < v.retired_at) END
      ))
),
candidate AS (
    SELECT COALESCE((w.settings->>'nearEdgeMetres')::float8, 0) AS near_m, point AS geom
    FROM workspaces w
    WHERE w.id = workspace AND (
        CASE WHEN effective_at IS NOT NULL AND EXISTS (
            SELECT 1 FROM workspace_setup s JOIN units u ON u.hierarchy_id = s.hierarchy_id
            WHERE s.workspace_id = w.id AND u.depth = 0 AND u.geom IS NOT NULL
        ) THEN EXISTS (
            SELECT 1 FROM workspace_setup s JOIN valid_units root ON root.hierarchy_id = s.hierarchy_id
            WHERE s.workspace_id = w.id AND root.depth = 0 AND ST_DWithin(
                root.geom::geography, point::geography, COALESCE((w.settings->>'areaMarginMetres')::float8, 0))
        ) ELSE detection_in_workspace(w, point) END
    )
),
classified AS (
    SELECT c.*,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
            WHERE p.role = 'exclusion' AND ST_Covers(f.geom, c.geom)
          ) THEN 'fixed_heat_source'
          WHEN forest.covers THEN 'inside'
          WHEN EXISTS (
            SELECT 1 FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
            WHERE p.role = 'forest' AND f.geom && metres_box(c.geom, c.near_m)
              AND ST_DWithin(f.geom::geography, c.geom::geography, c.near_m)
          ) THEN 'near_edge'
          ELSE 'outside'
        END AS forest_class,
        CASE WHEN forest.covers THEN forest.id END AS forest_feature_id,
        forest.distance_m
    FROM candidate c
    -- The covering feature with the lowest ID, or else the nearest feature
    -- with ties broken by ID. The index finds a few candidates by flat
    -- distance; the nearest of them bounds the box searched for the exact
    -- geodesic answer, so the result is the same as measuring every feature.
    LEFT JOIN LATERAL (
        SELECT f.id, true AS covers, 0::float8 AS distance_m
        FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
        WHERE p.role = 'forest' AND NOT ST_IsEmpty(f.geom) AND ST_Covers(f.geom, c.geom)
        ORDER BY f.id
        LIMIT 1
    ) covering ON true
    LEFT JOIN LATERAL (
        SELECT min(ST_Distance(n.geom::geography, c.geom::geography)) AS bound_m
        FROM (
            SELECT f.geom
            FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
            WHERE covering.id IS NULL AND p.role = 'forest' AND NOT ST_IsEmpty(f.geom)
            ORDER BY f.geom <-> c.geom
            LIMIT 8
        ) n
    ) nearby ON true
    LEFT JOIN LATERAL (
        SELECT f.id, false AS covers, ST_Distance(f.geom::geography, c.geom::geography) AS distance_m
        FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
        WHERE covering.id IS NULL AND p.role = 'forest' AND NOT ST_IsEmpty(f.geom)
          AND f.geom && metres_box(c.geom, nearby.bound_m)
        ORDER BY distance_m, f.id
        LIMIT 1
    ) nearest ON true
    CROSS JOIN LATERAL (
        SELECT COALESCE(covering.id, nearest.id) AS id, covering.id IS NOT NULL AS covers,
               COALESCE(covering.distance_m, nearest.distance_m) AS distance_m
    ) forest
)
SELECT workspace, detection, observed, c.forest_class,
    c.distance_m::real, c.forest_feature_id, COALESCE(units.paths, '{}'), units.snapshot,
    '{}'::jsonb,
    triage.reason, versions.ids, NULL::timestamptz, COALESCE(units.paths_by_hierarchy, '{}'),
    units.beat_paths,
    jsonb_build_object('hierarchy', units.snapshot, 'layerVersionIds', versions.ids,
                       'overlays', overlays.matches, 'forestClass', c.forest_class,
                       'forestFeatureId', c.forest_feature_id, 'triageReason', triage.reason)
FROM classified c
CROSS JOIN LATERAL (
    WITH covering AS (
        SELECT u.hierarchy_id, u.path, u.depth, u.code, u.name, l.slug, l.optional,
               ST_Contains(u.geom, c.geom) AS interior
        FROM valid_units u
        JOIN hierarchy_levels l ON l.hierarchy_id = u.hierarchy_id AND l.depth = u.depth
        WHERE ST_Covers(u.geom, c.geom)
          AND NOT EXISTS (SELECT 1 FROM draft d WHERE d.hierarchy_id = u.hierarchy_id AND d.depth = u.depth)
        UNION ALL
        SELECT d.hierarchy_id, u.path, u.depth, u.code, u.name, l.slug, l.optional, ST_Contains(u.geom, c.geom)
        FROM draft d JOIN draft_units u ON u.layer_version_id = d.id
        JOIN hierarchy_levels l ON l.hierarchy_id = d.hierarchy_id AND l.depth = u.depth
        WHERE u.path IS NOT NULL AND ST_Covers(u.geom, c.geom)
    ),
    -- Choose the first deepest path as the representative line. Prefer
    -- its ancestors when there is more than one unit at a level.
    representative AS (
        SELECT DISTINCT ON (hierarchy_id) hierarchy_id, path
        FROM covering ORDER BY hierarchy_id, depth DESC, path
    ),
    levels AS (
        SELECT DISTINCT ON (u.hierarchy_id, u.slug) u.hierarchy_id, u.slug, u.code, u.name
        FROM covering u JOIN representative r USING (hierarchy_id)
        WHERE NOT u.optional OR u.path @> r.path
        ORDER BY u.hierarchy_id, u.slug, (u.path @> r.path) DESC, u.path
    )
    SELECT
        (SELECT array_agg(DISTINCT path ORDER BY path) FROM covering) AS paths,
        (SELECT count(*) FROM covering WHERE slug = 'beat') AS beats,
        (SELECT count(*) FROM covering WHERE slug = 'beat' AND interior) AS interior_beats,
        (SELECT jsonb_object_agg(hierarchy_id, paths) FROM (
            SELECT hierarchy_id, array_agg(path ORDER BY path) AS paths
            FROM covering GROUP BY hierarchy_id
        ) paths_per_hierarchy) AS paths_by_hierarchy,
        COALESCE((SELECT jsonb_object_agg(hierarchy_id, paths) FROM (
            SELECT hierarchy_id, array_agg(path ORDER BY path) AS paths
            FROM covering WHERE slug = 'beat' GROUP BY hierarchy_id
        ) beats_per_hierarchy), '{}') AS beat_paths,
        COALESCE((SELECT jsonb_object_agg(h.slug, COALESCE((
            SELECT jsonb_object_agg(l.slug, jsonb_build_object('code', l.code, 'name', l.name))
            FROM levels l WHERE l.hierarchy_id = h.id
        ), '{}')) FROM hierarchies h WHERE h.workspace_id = workspace), '{}') AS snapshot
) units
CROSS JOIN LATERAL (
    SELECT CASE WHEN c.forest_class IN ('inside', 'near_edge') THEN
        CASE WHEN units.beats = 0 THEN 'no_unit'
             WHEN units.interior_beats >= 2 THEN 'overlapping_units'
             WHEN units.beats >= 2 THEN 'shared_boundary' END
    END AS reason
) triage
CROSS JOIN LATERAL (
    SELECT ARRAY(
        SELECT id FROM selected_layers
        UNION
        SELECT u.layer_version_id FROM valid_units u
        WHERE u.layer_version_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM draft d WHERE d.hierarchy_id = u.hierarchy_id AND d.depth = u.depth)
        UNION
        SELECT id FROM draft WHERE hierarchy_id IS NOT NULL
        ORDER BY 1
    ) AS ids
) versions
CROSS JOIN LATERAL (
    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'kind', p.overlay_kind, 'layer', p.slug, 'versionId', p.id, 'featureId', f.id::text,
        'code', f.code, 'name', COALESCE(NULLIF(f.name, ''), NULLIF(f.code, ''), p.name),
        'zone', CASE WHEN p.overlay_kind = 'protected_area' AND lower(btrim(f.attributes->>'zone')) IN ('core', 'buffer')
                    THEN lower(btrim(f.attributes->>'zone')) END
    )) ORDER BY p.slug, f.id), '[]') AS matches
    FROM selected_layers p JOIN layer_features f ON f.layer_version_id = p.id
    WHERE p.overlay_kind IS NOT NULL AND ST_Covers(f.geom, c.geom)
) overlays;
$$;
-- +goose StatementEnd


-- +goose StatementBegin
CREATE OR REPLACE FUNCTION alert_route(m detection_matches)
RETURNS TABLE(queue text, hierarchy_id uuid, unit_path ltree)
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN m.triage_reason IS NOT NULL OR beat.path IS NULL THEN 'triage'
                WHEN m.forest_class = 'near_edge' AND w.review_near_edge THEN 'edge_review'
                ELSE 'unit' END, beat.hierarchy_id, beat.path
    FROM workspaces w
    LEFT JOIN LATERAL (
        SELECT h.id AS hierarchy_id, p.path::ltree AS path
        FROM hierarchies h JOIN hierarchy_levels l ON l.hierarchy_id = h.id AND l.slug = 'beat'
        CROSS JOIN LATERAL jsonb_array_elements_text(m.beat_paths -> h.id::text) p(path)
        WHERE m.triage_reason IS NULL AND h.workspace_id = w.id
        ORDER BY l.depth DESC, h.id, p.path LIMIT 1
    ) beat ON true
    WHERE w.id = m.workspace_id AND m.forest_class IN ('inside', 'near_edge');
$$;
-- +goose StatementEnd

DELETE FROM workspace_setup_steps WHERE step IN ('units', 'people');
ALTER TABLE workspace_setup_steps DROP CONSTRAINT workspace_setup_steps_step_check,
    ADD CONSTRAINT workspace_setup_steps_step_check
        CHECK (step IN ('mode', 'workspace', 'hierarchy', 'layers', 'firms', 'forms', 'invitations'));
UPDATE detection_matches SET triage_reason = 'shared_boundary' WHERE triage_reason = 'shared_district';
ALTER TABLE detection_matches DROP CONSTRAINT detection_matches_triage_reason_check,
    ADD CONSTRAINT detection_matches_triage_reason_check
        CHECK (triage_reason IN ('shared_boundary', 'overlapping_units', 'no_unit'));
DROP TABLE install_public_feed;
ALTER TABLE agency_public_feed DROP COLUMN map_as_of, DROP COLUMN checked_at, DROP COLUMN failed_at;
DROP TABLE detection_places, unit_districts, workspace_districts;
