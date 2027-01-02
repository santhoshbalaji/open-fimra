# Deployment

| Folder | Contents |
|---|---|
| `compose/` | Docker Compose files for the public Fire Map, development stack and agency geo worker. |
| `scripts/` | Public database backups, restore drills, health checks and load replay. |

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
docker compose -p open-fimra-public --env-file .env.public -f deploy/compose/compose.public.yml up -d --build --wait
```

The official `postgis/postgis` image is built for amd64 only. Under emulation on an arm64 host, database server processes crashed during India-wide ingestion. On arm64, set `FIMRA_PUBLIC_DB_IMAGE` to an arm64 build of the same PostGIS version, such as `imresamu/postgis:17-3.5`. The first start loads the PostGIS extensions, so the database health check allows five minutes.

Set these overrides in `.env.public` if the public database needs different settings.

| Variable | Default | PostgreSQL setting |
|---|---:|---|
| `FIMRA_PUBLIC_DB_SHARED_BUFFERS` | `512MB` | `shared_buffers` |
| `FIMRA_PUBLIC_DB_EFFECTIVE_CACHE_SIZE` | `4GB` | `effective_cache_size` |
| `FIMRA_PUBLIC_DB_WORK_MEM` | `8MB` | `work_mem` |
| `FIMRA_PUBLIC_DB_MAINTENANCE_WORK_MEM` | `128MB` | `maintenance_work_mem` |
| `FIMRA_PUBLIC_DB_RANDOM_PAGE_COST` | `1.1` | `random_page_cost` for SSD storage |
| `FIMRA_PUBLIC_DB_TEMP_FILE_LIMIT` | `20GB` | `temp_file_limit` for each session |
| `FIMRA_PUBLIC_DB_LOG_TEMP_FILES` | `512MB` | `log_temp_files` |

Size these values for the memory available to Docker. PostgreSQL uses `effective_cache_size`
only to estimate the cost of a plan. Each sort or hash can use its own `work_mem`
allocation, including in parallel workers. Applying a change to these settings through
Compose recreates the database container using its existing data volume.

The temporary file limit stops a query whose sorts or hashes spill to disk before it fills the host. That query fails with an error and the database keeps running. The log records each temporary file over the logged size, with the statement that wrote it. Raise the limit only if you have the disk space.

Set the public API's poll options in `.env.public`.

| Variable | Default |
|---|---|
| `FIMRA_FIRMS_POLL_ENABLED` | `true`. Use `false` to disable the FIRMS poll and installation backfill workers even when a map key is configured. |
| `FIMRA_FIRMS_POLL_INTERVAL` | `5m` |
| `FIMRA_FIRMS_POLL_PRODUCTS` | Empty. The API uses `VIIRS_NOAA20_NRT,VIIRS_NOAA21_NRT,MODIS_NRT`. |
| `FIMRA_NOAA_NODD_POLL_INTERVAL` | `5m` |
| `FIMRA_NOAA_NODD_POLL_WINDOWS` and `FIMRA_NOAA_NODD_POLL_IDLE_INTERVAL` | Empty. Set both for daily UTC windows. |
| `FIMRA_NOAA_NODD_SATELLITES` | `n20,n21` |
| `FIMRA_CDSE_POLL_INTERVAL` | `10m` |
| `FIMRA_CDSE_POLL_WINDOWS` and `FIMRA_CDSE_POLL_IDLE_INTERVAL` | Empty. Set both for daily UTC windows. |
| `FIMRA_LSASAF_POLL_INTERVAL` | `5m` |
| `FIMRA_LSASAF_POLL_MINUTES` | Empty. Set distinct UTC minutes for an hourly probe and fallbacks. |

Set NOAA and CDSE windows to the hours your area's satellite passes arrive. Use comma-separated UTC ranges such as `08:00-10:00,20:00-22:00`. Windows can wrap midnight, with `24:00` allowed as an end. The idle interval must be at least as long as the feed's regular interval and at most `30m`. For LSA SAF, enter a comma-separated list of UTC minutes, such as `34,44,54`. The first minute of the hour probes the feed, and later minutes can skip network requests once the hourly batch is complete. The [API guide](../services/api/README.md#noaa-viirs-enterprise-fire-ingestion) describes the window and fallback rules.

Recreate `public-api` after changing these settings. With a UTC schedule, the next poll follows the configured grid. With the default flat cadence, an API restart or River leader change can enqueue a job when its current interval has no job yet.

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

## Public launch

The maintainer runs the data-only stack on the origin host. GitHub Pages
serves `https://fimra.cloud`. The browser reads the published files from
`https://data.fimra.cloud/published/` through Cloudflare.

### Start the origin

Use a dedicated Compose project and a private `.env.public` based on
`compose/public/.env.example`. Set `FIMRA_PUBLIC_CORS_ORIGINS=https://fimra.cloud`,
`FIMRA_PUBLIC_DB_PASSWORD`, `FIMRA_INGEST_BOUNDS` and the absolute paths
`FIMRA_PUBLISH_DIR`, `FIMRA_PUBLISH_MASK` and `FIMRA_REFERENCE_DIR`. On the
arm64 Mac, set `FIMRA_PUBLIC_DB_IMAGE=imresamu/postgis:17-3.5`. The host
loopback port is `18205` unless `FIMRA_PUBLIC_WEB_PORT` is set. Enable the
approved feeds in the env file. The reference data and mask must be in place
for enrichment and publishing to start. See the [geo worker guide](../services/geo-worker/README.md#publishing).
To publish state and district names and codes, [load the private reference
and configure the two worker roles](../tools/reference-data/README.md#load-and-activate-on-the-public-stack).

From the repository root on the launch host, use Docker Compose 2.24.4 or
newer. The second Compose file selects the data-only Caddy config and removes
the site build mount, so the origin can start without an Astro build.

```sh
docker compose -p open-fimra-public --env-file .env.public \
  -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
  --profile enrichment --profile publishing up -d --build --wait
```

Caddy accepts GET and HEAD on `/published/*` and `/healthz`. It caps request
bodies at 1 KB, adds `nosniff`, a no-referrer policy and framing protection,
and returns 404 for the site and API routes. `/healthz` checks Caddy.
The host health script checks the private API and its database. Browser
requests use simple GETs and single byte ranges. The CORS allowlist governs
which sites can read responses from browser scripts. The files are public.

Reload the Caddy configuration when deploying the Fire Map delivery update.
Full FlatGeobuf GETs accept gzip. A request with `Range` receives bytes from
the original file, and PMTiles responses always use the original encoding.
The site can read older snapshots during the rollout. The next publisher
cycle adds the state directory, download inventory and dossier lookup hints.

### Configure Cloudflare

1. Create one public Tunnel hostname, `data.fimra.cloud`, pointing to
   `http://public-web:8080` when `cloudflared` joins the public Compose network.
   If `cloudflared` runs directly on the Mac, use `http://127.0.0.1:18205`
   with the configured host port. Use a final `http_status:404` ingress rule
   for a locally managed tunnel. Set zone SSL/TLS encryption to **Full** and
   use HTTPS for public requests. The tunnel forwards HTTP on the local hop.
   Keep the public API and database on the private Compose network. [Cloudflare Tunnel origin settings](https://developers.cloudflare.com/tunnel/troubleshooting/https-origins/)
2. Add a Cache Rule with expression
   `(http.host eq "data.fimra.cloud" and starts_with(http.request.uri.path, "/published/") and http.request.method in {"GET" "HEAD"})`.
   Set **Eligible for cache**. For Edge TTL, use the origin cache-control
   header and bypass caching if it is absent. Set Browser TTL to **Respect
   origin**. Keep the default cache key, which includes the browser's `Origin`
   header. Keep **Always Online** off so the pointer's stale-on-error policy
   can apply. The pointer is fresh for 60 seconds, with 300 seconds each
   of stale-while-revalidate and stale-if-error. Versioned files
   are immutable for one year. Keep `.fgb` responses uncompressed and
   confirm `Content-Length` on a full response and `206` on a range read.
   Use the same default key on cold and warm measurements. [Cache Rule settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/), [default cache keys](https://developers.cloudflare.com/cache/how-to/cache-keys/), [range behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
3. Add one rate-limiting rule for `http.host eq "data.fimra.cloud"` and
   paths starting with `/published/`. Count by source IP. Use
   **1,000 requests per 10 seconds**, and **Block** for 10 seconds. One
   visitor who moves quickly around the map makes up to about 140 requests
   in 10 seconds, and people on one network can share an address. Confirm
   ordinary map sessions stay below the limit and verify a `429` during a
   controlled staging check. [Cloudflare rate-limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)
4. Keep optional analytics, injected scripts and cookie-setting challenges
   off for the public site and data host. Review the privacy notice against
   the actual settings before enabling the map.

### Keep the site quick on a busy host

The public Compose file gives `public-web` and `public-api` a larger share of
the processor than the usual 1024, and the publisher, enrichment and weather
workers a smaller one. The shares count only while containers compete for the
processor. An idle host runs every service at full speed. They do not help
when the host is short of memory or the whole Docker machine stalls.

| Service | `cpu_shares` | Why |
| --- | --- | --- |
| `public-web` | 4096 | Readers wait for it |
| `public-api` | 2048 | It reads the published files, and also fetches the feeds |
| `public-db` and the other workers | 1024 | The usual share |
| `public-publisher` | 512 | A version has minutes to spare |
| `public-enrichment`, weather workers | 256 | They work through queues |

Set `FIMRA_PUBLISH_WARM_URL` to let Cloudflare hold the first files of a
version before readers know of it. See step 4 of the
[addressed publication guide](../services/geo-worker/README.md#publishing).

### Back up the database and test recovery

Run these from the deployment checkout with Python 3.9 or later and Docker
Compose. Use a private directory outside the checkout that is dedicated to
this installation. The examples use `/srv/fire-map/backups`. On the Mac,
use the absolute path chosen for the launch host. Pass `--project` if the
Compose project has a different name.

```sh
python3 deploy/scripts/public-ops.py --env-file .env.public --backup-dir /srv/fire-map/backups backup
python3 deploy/scripts/public-ops.py --env-file .env.public --backup-dir /srv/fire-map/backups restore-test
```

The backup uses the credentials from the Compose environment file inside
`public-db`. By default it writes a plaintext custom-format dump to a
temporary file, verifies its table of contents with `pg_restore --list`, and
renames it atomically. Retention keeps the newest backup from each of the
latest 14 UTC days with backups and 8 ISO weeks with backups. Set
`--keep-daily` and `--keep-weekly` to change those counts. One count may be
zero to disable that group. Plaintext and encrypted dumps share the same
retention policy, and one dump can fill both a daily and a weekly slot.
Schedule a daily backup and keep an off-host copy of completed dumps. Store
a protected copy of the deployment environment file and reference inputs
separately.

Pass `--encrypt-key-file` to enable encryption. Use a file readable only by
the backup account and containing a strong, randomly generated passphrase.
Store the key outside the backup drive and keep a separate protected copy.
The backup streams the dump into OpenSSL and verifies it by streaming the
decrypted output into `pg_restore --list` before publishing the
`fire-map-<stamp>.dump.enc` file. OpenSSL is taken from `PATH` by default.
Use `--openssl /path/to/openssl` to select the executable explicitly. Put
these options before the subcommand in scheduled invocations.

```sh
python3 deploy/scripts/public-ops.py --env-file .env.public --backup-dir /srv/fire-map/backups \
  --keep-daily 3 --keep-weekly 2 --encrypt-key-file /secure/path/public-backup.key backup
python3 deploy/scripts/public-ops.py --env-file .env.public --backup-dir /srv/fire-map/backups \
  --encrypt-key-file /secure/path/public-backup.key restore-test
```

The restore drill picks the newest completed dump of either format and uses
the running database's PostGIS image. Before starting a container, it checks
the free space on the Docker database disk and measures the live database
size with a read-only query. A full restore requires free space for the live
database size plus a 20 GiB reserve. To change the reserve, use
`restore-test --restore-reserve-gib 30`. On a host running Docker in a VM,
set `FIMRA_PUBLIC_DOCKER_DATA_PATH` in the scheduler's environment to the
absolute path of the VM disk image or its directory on the host. The drill
then uses the smaller of the host and Docker free-space figures. If a
required measurement fails, the drill skips the restore and exits with an error.

If space is too low, the drill streams the whole dump through `pg_restore`
to `/dev/null` in a container with no network or live credentials. It exits
with an error that gives the free and required space and says whether the
backup could be read to the end. Free space and rerun `restore-test` to
complete the database restore and checks.

An encrypted dump requires its key, and the drill streams the decrypted data
directly into `pg_restore`. A full restore uses a uniquely named container
with fresh storage and no network. It checks the migrations, PostGIS extension,
absence of agency workspaces, and counts for detections, enrichment and ingest
runs. The drill removes the container and its data volume. Run it before
launch and after database upgrades.

To restore an encrypted dump manually, use the OpenSSL executable selected
for backups and stream into `pg_restore` against an empty recovery database.
Run this in Bash or Zsh so `pipefail` propagates a failure from either command.

```sh
set -o pipefail
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -pass file:/secure/path/public-backup.key -in '/srv/fire-map/backups/fire-map-<stamp>.dump.enc' | \
  pg_restore --exit-on-error --no-owner --no-privileges --dbname=fimra_restore
```

Backups cover the public database. The published directory can be
regenerated by the publisher using the restored database, reference inputs
and country mask, so it is excluded from the backups.

### Monitor the host

```sh
python3 deploy/scripts/public-ops.py --env-file .env.public --backup-dir /srv/fire-map/backups health
```

The script prints one line for each check and exits with status 1 if a check
fails. It checks API readiness, the pointer generation time and map cutoff
(two hours), the last successful poll of each enabled feed (six hours), free
space for the published files and database volume (10 GiB each), and the
newest completed backup in either format (30 hours). For each enabled source
it checks the published poll status and flags missing reports. Successful
polls can record zero detections. Each Docker command has 45 seconds by
default. Set `health --timeout 60` or `FIMRA_PUBLIC_HEALTH_TIMEOUT_SECONDS=60`
in the scheduler's environment to give each command more time. The
command-line option takes precedence. Run `health --help`
with the same global arguments to see the threshold options. To send failures to a webhook, set
`FIMRA_PUBLIC_HEALTH_WEBHOOK_URL` in the scheduler's private environment.
The script POSTs JSON with a `text` field containing the failed summaries.

Run `health` every five minutes with cron, a LaunchAgent or a systemd timer.
For cron, set `PATH` so the job finds Python and Docker.

```cron
*/5 * * * * /usr/bin/python3 /opt/open-fimra/deploy/scripts/public-ops.py --env-file /opt/open-fimra/.env.public --backup-dir /srv/fire-map/backups health
```

### Scheduler examples

For macOS, this LaunchAgent plist runs the backup daily. Replace absolute
paths for the deployment and the Docker CLI. For a separate health agent,
change its label and action, and use `StartInterval` of `300` in place of
`StartCalendarInterval`. Use the account that owns the running Docker context.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.openfimra.public-backup</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/python3</string>
    <string>/opt/open-fimra/deploy/scripts/public-ops.py</string>
    <string>--env-file</string><string>/opt/open-fimra/.env.public</string>
    <string>--backup-dir</string><string>/srv/fire-map/backups</string>
    <string>backup</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>2</integer><key>Minute</key><integer>0</integer></dict>
</dict>
</plist>
```

The Linux equivalent pairs `fimra-public-backup.service` with
`fimra-public-backup.timer`. Set the user to an account with access to the
public Docker deployment and backup directory.

```ini
# fimra-public-backup.service
[Unit]
Description=Back up the Open FIMRA public database

[Service]
Type=oneshot
User=fimra
ExecStart=/usr/bin/python3 /opt/open-fimra/deploy/scripts/public-ops.py --env-file /opt/open-fimra/.env.public --backup-dir /srv/fire-map/backups backup
```

```ini
# fimra-public-backup.timer
[Unit]
Description=Daily Open FIMRA public database backup

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
```

### Check the origin and enable Pages

Verify the public origin before setting the Pages variable. Check `/healthz`
for `200`. Check `/`, `/map/`, `/readyz`, an API path and a private publisher
path such as `/published/.latest.json` for `404`. A POST to a published file
should return `405`. A HEAD request for `latest.json` should return the
pointer cache policy and ETag, `Vary: Origin` and the site's CORS header with
`Origin: https://fimra.cloud`. An unlisted origin receives no CORS grant.

```sh
data=https://data.fimra.cloud/published
curl -fsSI -H 'Origin: https://fimra.cloud' "$data/latest.json"
weekly=$(curl -fsS -H 'Origin: https://fimra.cloud' "$data/latest.json" | \
  python3 -c 'import json, sys; print(json.load(sys.stdin)["points_7d"])')
curl -fsS --compressed -D - -o /dev/null "$data/$weekly"
curl -fsS -D - -o /dev/null -H 'Origin: https://fimra.cloud' -H 'Range: bytes=0-7' "$data/$weekly"
python3 deploy/scripts/public-load.py "$data/" --clients 8
```

On the Caddy origin, the first weekly GET should return `200` and
`Content-Encoding: gzip`. The range GET should return `206` with
`Content-Range: bytes 0-7/…` and use identity encoding. Check the CDN
endpoint as well to verify its encoding and range behavior.

The replay starts concurrent clients with empty local caches. Each reads
`latest.json`, the national overview, 24-hour points and two byte ranges of
the pinned seven-day FlatGeobuf. It reports p50/p95 latency per file category
and across the whole session, errors and any Cloudflare cache statuses. For a
cold CDN comparison, use an unpublished staging test on its own route or a
new version that the edge has yet to cache. Repeat with the same client count
and record the warm results. Keep client counts below the public rate limit
for ordinary latency measurements.

Review `/privacy/`, `/terms/` and the data credits with the live hosting
settings. In the GitHub repository's **Settings → Secrets and variables →
Actions → Variables**, set `FIRE_MAP_DATA_URL` to
`https://data.fimra.cloud/published/`. Run the **Public site** workflow on `main` to publish
the change, then open `/` and
`/data/` on `fimra.cloud`. Confirm the map renders and zoomed seven-day views
make successful range requests. To show the site without published hotspots, clear
`FIRE_MAP_DATA_URL` and run the same workflow.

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

### Public agency demo

The demo at `app.fimra.cloud` uses an isolated Compose project named
`open-fimra-demo`. It has its own PostGIS volume and Keycloak realm.
Only Caddy publishes a host port, at `127.0.0.1:18305`. The API, database
and identity service are on an internal network without Internet access.
Satellite polling and outbound notifications are disabled. The web app
lists the public accounts for the five agency roles. Use made-up details
only. File uploads are turned off and the optional geo-worker is omitted.

From the checkout root, create a private `.env.demo` file with two distinct
random passwords. The commands below generate hex passwords suitable for
interpolation in the database connection URL.

```sh
umask 077
{
  printf 'FIMRA_DEMO_DB_PASSWORD='
  openssl rand -hex 32
  printf 'FIMRA_DEMO_KEYCLOAK_DB_PASSWORD='
  openssl rand -hex 32
  printf '%s\n' 'FIMRA_DEMO_DB_IMAGE=imresamu/postgis:17-3.5'
} > .env.demo

docker compose --project-name open-fimra-demo --env-file .env.demo \
  -f deploy/compose/compose.demo.yml config --quiet
docker compose --project-name open-fimra-demo --env-file .env.demo \
  -f deploy/compose/compose.demo.yml up -d --build --wait
python3 deploy/scripts/demo-ops.py health
```

The image override selects native PostGIS on an arm64 Mac running OrbStack.
An amd64 host can omit it and use the official image. Leave
`FIMRA_DEMO_ORIGIN` unset for `https://app.fimra.cloud`. For a disposable
local smoke test, set it to `http://127.0.0.1:18305` before first start.
Keycloak imports its exact callback and sign-out URLs, the sign-in rules and
the notice on the sign-in page on first start with a fresh volume. A realm
that already exists keeps its earlier rules.

Route the `app.fimra.cloud` Cloudflare Tunnel hostname to
`http://127.0.0.1:18305` and preserve the public Host header. Use HTTPS at
Cloudflare and bypass edge caching for the hostname. After checking the origin
and signing in through the tunnel, set the repository variable `AGENCY_DEMO_URL`
to `https://app.fimra.cloud` and run the **Public site** workflow on `main`.
The agency page shows **Try the demo** when this variable is set.

Run `python3 deploy/scripts/demo-ops.py --env-file /absolute/path/to/.env.demo reset`
to restore the demo. The command stops the front door and API, recreates the
agency database and files, loads the synthetic fixtures with times relative to
the current clock, and waits for the demo to return. The Keycloak realm
and existing sign-in sessions are preserved. If reseeding fails, the command
leaves the front door stopped. Run reset again after resolving the error.

On macOS, create a user LaunchAgent for the account that runs OrbStack.
Set `ProgramArguments` to the absolute paths of Python 3 and
`deploy/scripts/demo-ops.py`, followed by `--env-file`, the absolute path of
the demo env file and `reset`. Set `StartCalendarInterval` to hour 3 and
minute 0 in host time. Give the agent a `PATH` that includes the directory
containing the OrbStack Docker CLI, and set `StandardOutPath` and
`StandardErrorPath` to operator-managed logs. A sleeping Mac runs the job
after waking. The container logs rotate automatically.

For verification on a disposable stack running at the loopback origin, run
`python3 deploy/scripts/demo-smoke.py --env-file /absolute/path/to/.env.demo`.
It checks the public routes and resets that stack after inserting test data.
With the site dependencies and Playwright Chromium installed, also run
`node apps/site/scripts/check-agency-demo.mjs` to check browser sign-in and
sign-out. Remove the disposable stack and volumes with
`docker compose --project-name open-fimra-demo --env-file .env.demo -f deploy/compose/compose.demo.yml down -v`.
