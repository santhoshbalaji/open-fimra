#!/bin/sh
set -eu

# Only this dedicated database is disposable. Keycloak uses demo_keycloak.
database=fimra_demo
case "${1:-ensure}" in
    ensure) ;;
    reset) dropdb --if-exists "$database" ;;
    *) echo 'Usage: demo-seed [ensure|reset]' >&2; exit 2 ;;
esac

exists=$(psql -XAt --dbname=postgres -c "SELECT 1 FROM pg_database WHERE datname = 'fimra_demo'")
if [ "$exists" = 1 ]; then
    ready=$(psql -XAt --dbname="$database" -c "SELECT to_regclass('public.demo_seed_ready') IS NOT NULL")
    if [ "$ready" = t ]; then
        exec goose -dir /migrations postgres "$FIMRA_DATABASE_URL" up
    fi
    # A previous seed interrupted before marking the database ready.
    dropdb "$database"
fi

find /demo-files -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
createdb --template=template0 "$database"
goose -dir /migrations postgres "$FIMRA_DATABASE_URL" up

# Load all fixtures through the existing replay and import paths. The replay uses
# database time and the CSV import preserves each observation's age from now.
fimra demo-replay
fimra ingest-firms -demo -file /demo/seed/demo.csv
psql -X --set=ON_ERROR_STOP=1 --dbname="$database" <<'SQL'
BEGIN;
-- Keep map metadata recent while leaving the layers effective for older records.
UPDATE layer_versions
SET published_at = now() - interval '7 days',
    overlay_from = CASE WHEN overlay_from IS NOT NULL THEN now() - interval '7 days' END
WHERE source_file = 'seed/demo-state';
CREATE TABLE public.demo_seed_ready (seeded_at timestamptz NOT NULL);
INSERT INTO public.demo_seed_ready VALUES (now());
COMMIT;
SQL
