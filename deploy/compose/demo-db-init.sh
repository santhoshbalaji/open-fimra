#!/bin/sh
set -eu

psql -X --set=ON_ERROR_STOP=1 --username="$POSTGRES_USER" --dbname=postgres <<'SQL'
\getenv keycloak_password FIMRA_DEMO_KEYCLOAK_DB_PASSWORD
CREATE ROLE demo_keycloak LOGIN PASSWORD :'keycloak_password';
CREATE DATABASE demo_keycloak OWNER demo_keycloak;
REVOKE CONNECT ON DATABASE demo_keycloak FROM PUBLIC;
SQL
