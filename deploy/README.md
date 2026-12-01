# Deployment

| Folder | Contents |
|---|---|
| `compose/` | Docker Compose files for the public Fire Map, development stack and agency geo worker. |

## Public Fire Map stack

`compose/compose.public.yml` is the origin stack for Open FIMRA Fire Map.
It uses its own PostGIS database, Compose network and volumes. A one-shot
service applies the migrations before the API starts. Run it with its own
environment file and dedicated credentials, published files and backups.

From the repository root, run `PUBLIC_FIRE_MAP_DATA_URL=/published/ make site-build`
to build the Astro site and
copy `deploy/compose/public/.env.example` to `.env.public`. Set
`FIMRA_PUBLIC_DB_PASSWORD` to a unique password using letters, digits, hyphens
and underscores. Set `FIMRA_INGEST_BOUNDS` and the absolute host path
`FIMRA_PUBLISH_DIR`. This directory can start empty. Keep it readable by the
container and use it only for approved public files. The default site build path is `apps/site/dist`. Set
`FIMRA_PUBLIC_SITE_DIR` to an absolute path to use another build.

Configure any satellite feeds to enable using the environment example. The
[FIMRA API guide](../services/api/README.md#public-profile) describes the public
profile and links to the feed settings.

```sh
docker compose -p open-fimra-public --env-file .env.public -f deploy/compose/compose.public.yml config --quiet
docker compose -p open-fimra-public --env-file .env.public -f deploy/compose/compose.public.yml up -d --build --wait
```

The official `postgis/postgis` image is built for amd64 only. Under emulation on an arm64 host, database server processes crashed during India-wide ingestion. On arm64, set `FIMRA_PUBLIC_DB_IMAGE` to an arm64 build of the same PostGIS version, such as `imresamu/postgis:17-3.5`. The first start loads the PostGIS extensions, so the database health check allows five minutes.

The default project name is `open-fimra-public`. Caddy is the only service
with a published host port. It listens at `127.0.0.1:18205` by default.
`FIMRA_PUBLIC_WEB_PORT` overrides that port. On the Compose network, Caddy
and the API listen on 8080 and PostGIS listens on 5432. The API readiness
probe runs inside its container.

Caddy serves the Astro build and proxies `/published/*` to the API's
static-file handler. Keeping the file handler in Go gives the binary and the
Compose origin the same CORS, range and cache behaviour. Only regular files
in the dedicated read-only mount can be downloaded. Use a separate access
control layer when staging this stack in slice 0.7. See the
[publication policy](../PLAN.md#62-publication-policy-and-rights-register)
before populating the directory.

To stop the stack and keep its data, run
`docker compose -p open-fimra-public --env-file .env.public -f deploy/compose/compose.public.yml down`.

### Fire Map terrain

Build the archives on the reference machine. On the data host, pass the
build directory and the host directory that backs `/published/` to the
installer. [Terrain build instructions](../services/geo-worker/README.md#fire-map-terrain)

```sh
python3 tools/reference-data/terrain_publish.py \
  "$HOME/fimra-data/reference/terrain/india-v1" "$FIMRA_PUBLISH_DIR"
```

The installer verifies the archives against the build manifest, copies them
to `v/basemap-india-v1/`, then switches `basemap/latest.json` atomically.
The observation publisher manages snapshot directories separately. Use a
new `TERRAIN_VERSION` for each changed build. Keep older archives available
for clients that already resolved them. Serve the terrain pointer with
revalidation and the versioned archives with immutable caching.

From outside the host, verify the pointer and test a browser-style range
request through the CDN.

```sh
curl -fsS https://data.fimra.cloud/published/basemap/latest.json
curl -fsS -D - -o /dev/null -r 0-16383 -H 'Origin: https://fimra.cloud' \
  https://data.fimra.cloud/published/v/basemap-india-v1/terrain-india-v1.pmtiles
```

Expect HTTP 206, `Content-Range: bytes 0-16383/<archive size>`, an
`Access-Control-Allow-Origin` value that allows the site, and
`Access-Control-Expose-Headers` containing `Content-Range`. Repeat for
`tree-india-v1.pmtiles`.

## Agency deployment

The production single-server bundle, offline install bundle and Helm chart
come in later phases.
