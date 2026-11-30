-- +goose Up
-- A constant default requires no rewrite. Bound the wait for the metadata lock.
SET LOCAL lock_timeout = '5s';
ALTER TABLE ingest_runs
    ADD COLUMN IF NOT EXISTS installation_poll boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS coverage_key bytea,
    ADD COLUMN IF NOT EXISTS latest_by_satellite jsonb;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION workspace_matching_enabled(settings jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT (settings->'matchingEnabled') IS DISTINCT FROM 'false'::jsonb;
$$;
-- +goose StatementEnd

CREATE TABLE IF NOT EXISTS detection_match_runs (
    ingest_run_id bigint PRIMARY KEY REFERENCES ingest_runs (id) ON DELETE CASCADE,
    retry_after timestamptz NOT NULL DEFAULT clock_timestamp() + interval '1 minute'
);

-- Keep the legacy encryption context so the adopted ciphertext opens without
-- the migration needing access to FIMRA_SETTINGS_KEY.
CREATE TABLE IF NOT EXISTS installation_settings_secrets (
    name text PRIMARY KEY CHECK (name = 'firms_map_key'),
    seal_context text NOT NULL,
    key_id text NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL,
    hint text NOT NULL CHECK (char_length(hint) <= 4),
    set_at timestamptz NOT NULL DEFAULT now(),
    set_by text NOT NULL
);
INSERT INTO installation_settings_secrets
    (name, seal_context, key_id, nonce, ciphertext, hint, set_at, set_by)
SELECT name, workspace_id::text, key_id, nonce, ciphertext, hint, set_at, set_by
FROM workspace_settings_secrets
WHERE name = 'firms_map_key'
ORDER BY set_at DESC, workspace_id
LIMIT 1
ON CONFLICT DO NOTHING;

-- Store each validated scan once before projecting it into agency watches.
-- The coverage records which area the parser retained for this scan.
CREATE TABLE IF NOT EXISTS lsasaf_feed_scans (
    slot timestamptz PRIMARY KEY,
    first_listed_at timestamptz NOT NULL,
    validated_at timestamptz,
    coverage_keys bytea[] NOT NULL DEFAULT '{}',
    pixels jsonb,
    ingest_run_id bigint REFERENCES ingest_runs (id) ON DELETE SET NULL,
    CHECK ((validated_at IS NULL AND pixels IS NULL AND cardinality(coverage_keys) = 0)
        OR (validated_at IS NOT NULL AND pixels IS NOT NULL AND cardinality(coverage_keys) > 0))
);

-- These are current installation facts, including successful empty polls.
-- Keep the old workspace run records for the agency's history.
CREATE OR REPLACE VIEW installation_feed_health AS
SELECT source, product, max(started_at) AS last_poll_at,
       max(fetched_at) FILTER (WHERE status = 'succeeded') AS last_success_at,
       max(latest_observed_at) AS latest_observation_at,
       extract(epoch FROM now() - max(latest_observed_at)) AS delay_seconds
FROM ingest_runs
WHERE installation_poll AND kind = 'poll'
GROUP BY source, product;

CREATE OR REPLACE VIEW installation_feed_satellites AS
SELECT h.source, h.product, sat.name AS satellite, h.last_success_at,
       max(sat.observed_at::timestamptz) AS latest_observation_at,
       extract(epoch FROM now() - max(sat.observed_at::timestamptz)) AS delay_seconds
FROM installation_feed_health h JOIN ingest_runs r ON (r.source, r.product) = (h.source, h.product)
CROSS JOIN LATERAL jsonb_each_text(r.latest_by_satellite) AS sat(name, observed_at)
WHERE r.installation_poll AND r.kind = 'poll'
GROUP BY h.source, h.product, sat.name, h.last_success_at
UNION ALL
SELECT h.source, h.product, 'Meteosat-9', h.last_success_at, h.latest_observation_at, h.delay_seconds
FROM installation_feed_health h WHERE h.source = 'lsasaf';

-- +goose Down
SET LOCAL lock_timeout = '5s';
DROP VIEW IF EXISTS installation_feed_satellites;
DROP VIEW IF EXISTS installation_feed_health;
DROP TABLE IF EXISTS lsasaf_feed_scans;
DROP TABLE IF EXISTS installation_settings_secrets;
DROP TABLE IF EXISTS detection_match_runs;
DROP FUNCTION IF EXISTS workspace_matching_enabled(jsonb);
ALTER TABLE ingest_runs
    DROP COLUMN IF EXISTS latest_by_satellite,
    DROP COLUMN IF EXISTS coverage_key,
    DROP COLUMN IF EXISTS installation_poll;
