# Core API

The core service uses the development sign-in server to verify access tokens. It reads each signed-in user's role grants from PostgreSQL. River workers run a heartbeat and a feed health check on startup and every five minutes. The heartbeat leaves application data alone.

## Run locally

From the repository root, with Go 1.26 or later:

```sh
make dev
make db-migrate
make api-test-integration
make demo-detections
make api-run
```

The integration tests check sign-in with all four demo users. They also exercise reference matching, replay a synthetic feed across two months and decode detection tiles to check access and filters. They group synthetic reference clusters into incidents and check what each demo user sees and may do. They run a backfill three times, make a feed go silent on a fake clock and check the feed health endpoint. Run them before starting the API, so the test worker can pick up its scheduled heartbeat. `make api-test` and `make api-lint` run without the development stack.

| Variable | Development default |
|---|---|
| `FIMRA_DATABASE_URL` | `postgres://fimra:fimra-dev@127.0.0.1:15432/fimra?sslmode=disable` |
| `FIMRA_OIDC_ISSUER` | `http://127.0.0.1:18180/realms/open-fimra` |
| `FIMRA_OIDC_AUDIENCE` | `open-fimra-api` |
| `FIMRA_OIDC_DISCOVERY_URL` | The issuer. Where the API reads the identity provider's settings and keys. Set it to the provider's local address when the issuer is a public address the API cannot reach itself, for example behind an access gateway. |
| `FIMRA_OIDC_EXTRA_ISSUERS` | Empty. Other addresses of the same identity provider whose tokens are also accepted, separated by commas, for example the local address while people also sign in through a public one. |
| `FIMRA_HTTP_ADDR` | `127.0.0.1:18090` |
| `FIMRA_FIRMS_MAP_KEY` | Empty. The installation can poll with its encrypted key saved in settings. |
| `FIMRA_INGEST_BOUNDS` | Empty. Uses the union of enabled workspace boundaries and their configured margins. Set a WGS 84 box as `west,south,east,north` for an installation-wide area. |
| `FIMRA_FIRMS_POLL_ENABLED` | `true`. Set to `false` to stop the API's FIRMS polling and backfill workers even when a key is available. |
| `FIMRA_FIRMS_POLL_INTERVAL` | `5m`. A Go duration of at least `1m`. |
| `FIMRA_FIRMS_POLL_PRODUCTS` | `VIIRS_NOAA20_NRT,VIIRS_NOAA21_NRT,MODIS_NRT` |
| `FIMRA_FIRMS_BACKFILL_PRODUCTS` | `VIIRS_NOAA20_SP,VIIRS_NOAA21_SP,MODIS_SP` |
| `FIMRA_UPLOAD_DIR` | `.geo-uploads` (at the repository root when using Make) |
| `FIMRA_EXPORT_DIR` | `.geo-exports` (at the repository root when using Make). The geo worker writes export files here. |
| `FIMRA_EXPORT_TTL` | `24h`. How long a finished export can be downloaded, as a Go duration of at least one minute. |
| `FIMRA_ATTACHMENT_DIR` | `.form-attachments` (at the repository root when using Make). Photos and files from field reports. See [Attachments](#attachments) for the other attachment settings. |
| `FIMRA_CORS_ORIGINS` | `http://127.0.0.1:4200,http://localhost:4200` |
| `FIMRA_SETUP_CODE` | Empty. On a fresh install the API then prints a one-time setup code in its log. See [First-run setup](#first-run-setup). |
| `FIMRA_SETTINGS_KEY` | Empty, which turns encrypted settings off. A base64-encoded 32-byte key, for example from `openssl rand -base64 32`. |
| `FIMRA_SETTINGS_OLD_KEYS` | Empty. Earlier settings keys, separated by commas, during a key rotation. |

When run through Make, the database URL defaults to `DATABASE_URL` and the issuer uses `FIMRA_KEYCLOAK_PORT`. Use these defaults with the local stack.

## Public profile

Set `FIMRA_PROFILE=public` to run the Open FIMRA Fire Map ingest service. The
default profile is `agency`. Public startup requires an explicit
`FIMRA_DATABASE_URL` for a dedicated, migrated PostGIS database and refuses
databases containing any workspace. Keep credentials, queues, storage and
backups separate from agency installations. Set `FIMRA_HTTP_ADDR` to choose
the API bind address.

Set `FIMRA_INGEST_BOUNDS` to a WGS 84 box in west, south, east, north order
such as `66,5,100,39` for India-wide ingestion. The box controls ingestion.
The publication policy still requires clipping to India before release.
FIRMS reads `FIMRA_FIRMS_MAP_KEY` from the environment. NOAA NODD, Sentinel-3
and Meteosat use the connector settings below. Polls record freshness in
`installation_feed_health` and `installation_feed_satellites`. The public
profile skips workspace matching, agency alerts, notification jobs, export
cleanup and first-run setup. It needs no OIDC settings. The current CLI
maintenance commands require the agency profile.

`GET /healthz` and `GET /readyz` report process and database health. If
`FIMRA_PUBLISH_DIR` points to a dedicated directory of approved public files,
`/published/<file>` serves read-only files with byte range support.
`latest.json` is fresh for 60 seconds and uses a content ETag for revalidation.
Versioned files use a one-year immutable cache policy, an ETag and Last-Modified.
Other approved files revalidate before reuse. Directory listings are disabled.
Set `FIMRA_PUBLIC_CORS_ORIGINS` to a comma-separated list of allowed browser
origins. The fallback is `FIMRA_PUBLISH_ORIGINS` or `*`. The API accepts GET,
HEAD and their preflights for the files. The data-host Caddy profile exposes
GET and HEAD for browser requests using simple single-byte-range headers.

See [Publishing](../geo-worker/README.md#publishing) for the snapshot
publisher, version layout, download schemas and retention.

See the [public Compose stack](../../deploy/README.md#public-fire-map-stack)
for the separate database, migrations and Caddy origin. See the
[geo worker guide](../geo-worker/README.md#satellite-footprints-and-tree-cover)
for `FIMRA_REFERENCE_DIR`, footprint and tree-cover batches, the calibration
command and fixed-heat review. Run
`make public-profile-test-integration` against the backend stack to test the
public runtime on a fresh test database.

## Endpoints

- `GET /healthz` returns 200 while the service is running.
- `GET /readyz` returns 200 when PostgreSQL responds and 503 when it cannot be reached.
- `GET /api/v1/workspaces/{slug}/feeds` returns feed health for workspace administrators. See [Feed health](#feed-health).
- `/api/v1/workspaces/{slug}/forms` and the alert's `submissions` and `attachments` hold forms and field reports. See [Forms and field reports](#forms-and-field-reports).
- `/api/v1/devices` registers field phones, and `/api/v1/workspaces/{slug}/devices` lets administrators see and wipe them. See [Field phones and push](#field-phones-and-push).
- `/ogc/workspaces/{slug}` is the read-only GIS link, and `/api/v1/access-keys` manages the personal access keys it accepts. See [GIS link](#gis-link).
- `GET /api/v1/workspaces/{slug}/work` returns the map panel for the caller's area: the number of hotspots, open and late cases, the four work lists (`due_now`, `needs_unit`, `waiting_report`, `waiting_review`), the units one level down, and each open case's place and list. It takes the same `from`, `to`, `classes`, `large` and `unitPath` as the detection tiles, so its numbers match the dots drawn. `GET /alerts?bucket=…&sort=due` lists one work list, and `group=open` lists every open case of any age.
- `GET /api/v1/workspaces/{slug}/alerts/{id}/lead` lists who can lead a case: people on duty where it lies, then on duty in units asked for help, then everyone in its units. `POST` with `{"userId", "note"}` stores the lead, records who chose them and, when the case waits for it, the Assigned step.
- `GET /api/v1/workspaces/{slug}/alerts/{id}/context` returns the case's satellite passes with their pixels, and the hotspots seen within 5 km in earlier seasons.
- `GET` and `PUT /api/v1/workspaces/{slug}/settings/cases` read and change, for workspace administrators, which level takes new cases first (`range` or `division`) and whether maps may show outside satellite pictures.
- `GET /api/v1/me` takes an access token in the `Authorization: Bearer` header. It returns the caller's `subject`, `username` and `roleAssignments`. Each assignment includes the workspace slug and name, hierarchy slug, role, unit code and name, level slug, path, the unit's `bounds` as `[west, south, east, north]` in degrees (null for a unit without a shape) and beat count. The field app fits its map to these bounds. A grant to one beat counts that beat. A signed-in user without grants gets an empty list. A missing or rejected token gets a JSON error and a bearer challenge with HTTP 401.

The service finds the signing keys through OpenID Connect discovery and caches them. It checks the issuer, audience and token times. It allows 30 seconds for differences between clocks.

## Control-room summary

`GET /api/v1/workspaces/{slug}/summary` accepts the alert queue's `hours` (1–720, default 168), `class` and `unitPath`. A workspace grant is required. Counts cover all matching records, including those on later queue pages.

| Field | Meaning |
|---|---|
| `detections`, `today` | Counts by forest class. Both use observation time and the same grants as detection tiles. The first uses the selected window. Today runs from midnight in India Standard Time (`Asia/Kolkata`) through the current time, independently of the window. Both apply the class and unit filters. |
| `queues`, `steps` | Routed alerts by queue and current workflow step. Grants and filters use the routing snapshot saved with each alert, including after a layer is published. Review and triage require a covering review grant. A missing count means zero. |
| `active`, `pendingReports` | Counts of alerts at a nonterminal step and alerts whose current step has the report-pending flag, respectively. |
| `overdue` | An alert counts once if the time since it entered its current step is strictly greater than the shortest non-null limit on an outgoing transition. At the deadline it is still on time. A step with no limit cannot be overdue. |
| `responseSeconds` | Median, 90th percentile and `count` of alerts for each milestone. `alerted` runs from the satellite observation to the alert being raised. `acknowledged`, `team_sent`, `reached_site`, `controlled` and `extinguished` run from the alert being raised to the first step-log entry for that step. Each milestone includes only alerts that reached it. An empty sample gives null for both values. |
| `feedHealth` | Current status and satellite latency by source and product, using the same thresholds and samples as the feeds endpoint. Root grants get the workspace-wide list (empty before the first poll). Other grants get null. |

The counts come from [scope.sql](scope.sql), which chooses the detections and alerts a caller may see in a time window, followed by [summary.sql](summary.sql). Situation reports start with the same text, so the two always agree.

The demo budget is 500 ms at the 95th percentile. The integration suite times 20 signed summary requests per granted demo account against the local database. This includes token verification and response encoding. The handler runs a counts query, then reads feed facts for a root grant and latency samples when the workspace has polled feeds. With 11 demo detections and seven routed alerts, a local run measured 5.73 ms at the 95th percentile for the state administrator, 2.35 ms for the division officer and 2.79 ms for the beat guard. CI reports fresh measurements for each run.

## Situation reports

A situation report is a printable summary of one unit for one day, a range of days or the past hours. Anyone with a role in a workspace can make one for their own units and every unit below them. A report shows only what the dashboard and the alert queue show that person.

| Request | What it does |
|---|---|
| `GET /api/v1/workspaces/{slug}/situation-report/units` | Lists the units the caller may report on, with each unit's hierarchy, path, name, depth and level label |
| `GET /api/v1/workspaces/{slug}/situation-report` | Returns a report as JSON, for the web page |
| `POST /api/v1/workspaces/{slug}/situation-reports` | Saves a report and queues its PDF. Returns 202 with the status and a `Location` header. |
| `GET /api/v1/workspaces/{slug}/situation-reports/{id}` | Returns the status: `draft`, `pending`, `ready`, `failed` or `expired`, with the page count, file size and file name |
| `GET /api/v1/workspaces/{slug}/situation-reports/{id}/file` | Downloads a ready PDF |

The GET takes query parameters and the POST takes a JSON object with the same names:

| Field | Meaning |
|---|---|
| `from`, `to` | Days such as `2026-03-15`, in India Standard Time, both included. `to` defaults to `from`. A report covers at most 184 days and cannot end after today. A period that includes today ends when the report is made. |
| `hours` | Instead of days: the hours before now, from 1 to 720, as on the dashboard |
| `unitPath`, `hierarchy` | The unit, such as `ds.c1.d1` in `territorial`. The hierarchy defaults to the caller's own. Without a unit path the report is for the caller's highest granted unit, or for all their units when they have several at the same level. |

A unit outside the caller's units gets 403 and an unknown unit 404. A caller without a role in the workspace gets 403.

### What a report holds

- `counts`: the dashboard's numbers for the same window and unit, from the same SQL. Detections by forest class, alerts by queue and current step, active, overdue and waiting for a report, and response times for every milestone. A report on a whole hierarchy, such as the state, also counts alerts that matched no unit, like the dashboard without a unit filter.
- `alerts`: the total, active and closed alerts. Alerts are counted by observation time. Steps, active, closed, overdue and field reports are as of the moment the report is made, also for a period in the past.
- `incidents`: incidents with at least one alert in the period, with how many were opened in the period (their first alert the caller can see was observed in it), are active, closed and overdue, and a list of up to 200. Counts, times and places use only the member alerts the caller may see, as in the incident view.
- `fieldReports`: the forms submitted for the period's alerts, approved, returned and waiting for review, and the forms missing: an alert is at a step whose assigned form has no submission that counts. `forms` breaks these down by form.
- `overdueAlerts`: up to 200 alerts past their time limit, with their step, when they entered it and by how much they are late.
- `units`: alerts, active, overdue, waiting for a report and forms missing for each unit one level below the report's unit, labelled with the workspace's own level name in `unitLevel`.
- `map`: the unit's outline, the units below it, published forest, the period's alerts (the latest 5,000 with their observation times) and the bounds of their incidents, as GeoJSON geometry and points in WGS 84.
- `labels` and `notes`: the words for each code, and how the numbers are worked out. The web page and the PDF print both as they are.

Places are named with the levels below the report's unit, such as `Range 2 › Beat 05`, using the names saved with each alert.

### PDF files

To draw the exact report shown on screen, add `snapshot=1` to the GET, then send the returned `snapshotId` in the POST body. The GET saves a draft containing the report. The POST queues that draft or retries a failed job for it. A POST with a unit and period still works out and queues a new report in one request.

The [geo worker](../geo-worker/README.md#how-situation-reports-are-drawn) draws the saved report as a PDF. Only the requester can read the status or download the PDF. For a saved view, their grants must still match the ones used to make it. A report and its file are kept for `FIMRA_EXPORT_TTL` (24 hours by default). After that the download returns 410 and the API clears the content and file. The database refuses changes to a saved report's request or content.

Making a report, preparing a PDF and downloading it are recorded in the audit log as `report.view`, `report.create` and `report.download`, with the period, unit and number of alerts.

## Daily situation returns

Daily returns use saved situation report snapshots. A workspace administrator
sets one reporting hierarchy, level, local time zone, cutoff and approver
role for a season. The closing date names the day of the cutoff. Its window
starts at the previous day's cutoff in the same time zone. A return filed
early shows figures through its submission time.

| Request | What it does |
|---|---|
| `POST /api/v1/workspaces/{slug}/daily-return-policy` | Configure a season using `hierarchy`, `level`, `timeZone`, `cutoff` (HH:MM), inclusive `from` and `to`, and `approver` (`state_admin` or `division_officer`). Seasons cannot overlap. |
| `GET /api/v1/workspaces/{slug}/daily-returns` | Read coverage and daily and season figures for `day`. Use `scope` to select the descendants of a circle or another parent unit. Omit `day` for the latest configured reporting day up to today. |
| Same GET with `unit` | Read that unit's return, permissions and revision history. Add `revision` with its ID to open an earlier revision. |
| `POST /api/v1/workspaces/{slug}/daily-returns?day=…&unit=…` | Submit with `action=submit`, `nil`, `remarks` and `received` (the number of instances of assistance received). For a correction, set `base` to the latest revision ID. |
| Same POST with `action=approved` or `action=returned` | Review the latest revision by ID in `base`. A return for correction requires `remarks`. |
| Same POST with `action=pdf` | Queue a PDF of an approved revision in `base`, in English or Hindi. Poll and download using the situation report endpoints. |

The producing unit's permanent grant permits submission. A separate person
with the designated role and scope reviews it. A correction appends a new
snapshot. The original figures, submitter and review decision stay available.
PDF jobs expire as usual and can be prepared again from the retained revision.

Sources are routed alerts, including manual intake. Outcomes come from
per-alert dispositions and verification comes from flash reports and recorded
outcomes. Assistance requested comes from dispatch support requests. Area uses
one damage assessment per incident and labels approved and provisional
figures separately. Historical forms describe the method in text. Where that
text and the survey indicator give no reliable category, the return shows
the area under **Method unspecified**. Response times give elapsed seconds and
the number of measured transitions within, past or without a season target.
An estimated time alone is shown as unmeasured.

Coverage uses the unit boundary versions valid at cutoff, or the current
versions while the cutoff is ahead. A filed nil return shows zero figures. A gap is a
unit whose cutoff has passed without a submission. A roll-up uses the last
approved revision when available and otherwise uses a submitted revision
awaiting review. Source, incident and area facts follow one dispatch lead.
The roll-up deduplicates those facts by their record IDs. Season totals count
distinct cases and use the latest available approved area per incident, or the
latest provisional area when no approved figure exists. Active and overdue
counts show the selected day's position.

Cutoff notifications use ordinary workspace rules. The worker records one
approaching event and one missed event per unit and reporting day. The
approaching window is the hour before cutoff. Recipients follow the matching
rule and their current scope. In-app notices link to the unit and day. Email is
available for workspaces that have email delivery set up.

Run `make demo-daily-returns` with the synthetic demo loaded to see an approved
nil return, a missing return and a corrected assessment in the state roll-up.

## Detection tiles

`GET /api/v1/workspaces/{slug}/tiles/detections/{z}/{x}/{y}.mvt` takes a bearer token. It returns a Mapbox vector tile with content type `application/vnd.mapbox-vector-tile` and one layer named `detections`. An allowed request with no features returns HTTP 204. A missing or invalid token gets 401. A signed-in caller without a role in the workspace gets 403.

A grant covers matched paths at or below the granted unit in that hierarchy. A grant at a hierarchy root covers every match in the workspace, including matches with no unit.

- `from` and `to` are times such as `2027-01-02T10:00:00Z` and choose a window of up to 400 days. Without them, `hours` looks back from now: 168 by default, from 1 through 720.
- `unitPath` limits matches to a whole unit path prefix, such as `ds.c1.d1`.
- `classes` is a comma-separated list. By default the tile includes `inside`, `near_edge` and `fixed_heat_source`. Add `outside` to the list to show those points too.
- `large=true` keeps only the hotspots of large fires: incidents with three or more VIIRS hotspots in one satellite pass.
- The cross-origin allowlist accepts a comma-separated list of origins in `FIMRA_CORS_ORIGINS`. Allowed origins can send the `Authorization` header after a browser preflight.

| Properties | Meaning |
|---|---|
| `id`, `observed_at` | Detection ID and observation time in Unix seconds |
| `age` | The public map's groups: 0 for the last 24 hours, 1 for 1 to 3 days, 2 for older |
| `forest_class`, `large` | Tree cover class, and whether the hotspot belongs to a large fire |
| `alert_id` | The case opened for the hotspot, or empty |
| `beat_name`, `range_name`, `division_name` | Names from the first hierarchy by slug at the time of matching. Missing values are empty. |
| `source`, `satellite` | Feed and satellite |

After `make demo-detections`, a tile that covers the demo workspace can be requested with a demo user's signed-in token.

```sh
curl -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:18090/api/v1/workspaces/demo/tiles/detections/8/189/116.mvt?classes=inside,near_edge,outside,fixed_heat_source' \
  -o /tmp/detections.mvt
```

## Installation ingestion and workspace matching

Live connectors poll the installation coverage once per product. The default coverage is the union of workspace boundaries and their configured area margins. Rectangular source requests use the envelope and the database clips records to coverage. Set `FIMRA_INGEST_BOUNDS` to a WGS 84 box such as `66,5,100,39` for a broad India-wide area. Explicit coverage works with zero workspaces.

PostgreSQL caches the default coverage and its envelope across polls and API processes. Polls check a revision list that tracks workspace additions and removals and changes to boundaries, margins, or matching status that affect coverage. A refresh runs the original per-workspace geography buffers and computes the union once, preserving the full footprint of every buffered boundary. Explicit bounds bypass the workspace cache.

FIRMS, NOAA NODD and Sentinel-3 insert one shared detection per source and record key. FIRMS standard-processing and NOAA records that report the same observation link to the first record. File imports and existing backfills use the same insertion and linking step. Meteosat also stores each scan, detection and footprint once for the installation. Its source key includes the scan slot and native grid row and column.

The matcher runs after the ingest transaction commits. It applies each workspace's area, forest class, hierarchy and routing rules. The existing alert transactions open workflows, group incidents and create notifications. A River job retries a committed batch if matching fails. Replaying a batch preserves existing alerts. Publishing a layer can match detections that arrived before the workspace or layer existed, within the selected replay window. A workspace can pause matching with `"matchingEnabled": false` in its settings. Historical records remain available, and shared detections can outlive a workspace.

## FIRMS ingestion

Set `FIMRA_FIRMS_POLL_ENABLED=false` to disable the API's FIRMS poll and backfill workers. When enabled, a River job polls on startup and every five minutes by default. Each request covers today and yesterday in UTC. Change the cadence with `FIMRA_FIRMS_POLL_INTERVAL` or set `FIMRA_FIRMS_POLL_PRODUCTS` to a comma-separated list of distinct products from the live defaults. River deduplicates starts within the same UTC interval, and a database lock allows only one FIRMS poll across API replicas. A tick that is already an interval late, or runs while a previous poll is still working, is skipped. A poll has up to 14 minutes to finish.

Each poll uses the installation's encrypted saved key, with `FIMRA_FIRMS_MAP_KEY` as a deployment fallback. An unreadable saved key fails the installation's FIRMS runs. Each request records a single fetch time and outcome. Existing installations adopt the most recently saved workspace key when applying migration 45.

The live defaults are NOAA-20 and NOAA-21 VIIRS and the MODIS product for Aqua. Suomi NPP and Terra are retired as live sources. Delivery of new Suomi NPP observations ended on 2 November 2026 and new Terra observations ended on 1 December 2026. Historical records from both satellites remain available for import and linking. [NASA FIRMS transition notices](https://firms.modaps.eosdis.nasa.gov/content/notifications/firms/news.html)

The process-local limiter allows 5,000 transactions per 10 minutes per key across polls, key tests and queued backfill. It budgets one transaction per requested day and one per availability check. With three products, two days and a five-minute cadence, budget 12 transactions per 10 minutes for the installation coverage. At a one-minute cadence that is 60. Allow headroom for backfill, tests and other processes using the same key. Each poll, backfill chunk or import records its kind, time window, counts and outcome in `ingest_runs`.

The poller, backfill and connection test share one rate limiter for each key. NASA allows 5,000 transactions in each 10 minutes per key, and says a larger request may count as more than one. The limiter counts one transaction for each day a request asks for, which overestimates on purpose. It counts only the requests of its own process, so a backfill run from the command line has its own share.

Use `make ingest-fixture FILE=path/to/file.csv` to import a file without calling FIRMS. The product defaults to `VIIRS_NOAA20_NRT`. Set `PRODUCT` to match an input file from a different product. `make demo-detections` uses the synthetic NOAA-20 file and shifts its observation times to the current hour.

## Layer imports

Use a bearer token for an account with the `state_admin` role at a workspace
root. Start the [geo worker](../geo-worker/README.md) to process uploads.

Send `POST /api/v1/workspaces/{slug}/layer-imports` as a multipart form.
The file may be up to 32 MiB.

| Part | What to send |
|---|---|
| `file` | One `.gpkg`, `.zip` containing a Shapefile, `.geojson`, `.kml` or `.kmz` file |
| `layerSlug` | Lowercase letters, digits and hyphens. Reuse a slug to make a new version of the same layer. |
| `layerName` | The display name for a new layer |
| `role` | `hierarchy`, `forest`, `exclusion` or `analysis` |
| `hierarchy` | The workspace hierarchy slug, required for the hierarchy role |
| `settings` | A JSON object with any of the settings below |

| Setting | What it does |
|---|---|
| `nameField`, `codeField` | Read a feature name or code from the chosen source field. A hierarchy requires `nameField`. |
| `parentCodeField` | Read a hierarchy unit's parent code from the chosen field |
| `sourceLayer` | Select a named source layer if the file contains more than one |
| `depth` | The existing level number, required for a hierarchy. The root level is 0. |
| `parentVersionId` | Optional ID of a ready hierarchy draft from the preceding level. The worker otherwise uses current published parent units. |
| `coverageVersionId` | Optional ID of a ready hierarchy draft in the same workspace, used to review forest coverage |

For example, this uses the synthetic forest file from the repository root:

```sh
curl -H "Authorization: Bearer $TOKEN" \
  -F 'file=@seed/demo-state/forest.geojson' \
  -F 'role=forest' -F 'layerSlug=forest' -F 'layerName=Forest' \
  -F 'settings={"nameField":"name","codeField":"code"}' \
  http://127.0.0.1:18090/api/v1/workspaces/demo/layer-imports
```

The API returns HTTP 202 with a `versionId` and a `Location` header. Use
`GET /api/v1/workspaces/{slug}/layer-imports/{versionId}` to read the draft.
Its import status is `pending`, `ready` or `failed`. The response includes
`sourceCrs` (the source coordinate system, if known), `featureCount`,
`unitCount` and `problems`. A ready draft can still have review items that
must be resolved before publishing. Each item has a `kind`, `message`,
`blocksPublish` flag and, where available, a `featureRef`. A reference like
`feature:3` means the third feature read from the selected source layer.

### Preview and publish

All layer routes require a state administrator grant at a workspace root.

- `GET /api/v1/workspaces/{slug}/layer-imports` lists existing layers,
  hierarchy levels and the 100 most recent uploads.
- `GET /api/v1/workspaces/{slug}/layer-imports/{versionId}/preview?days=30`
  checks detections against the published layers and against the same set with
  the ready draft swapped in. Included and excluded counts show changes in
  alert eligibility. The preview includes up to 20 examples per group. A detection can appear in more than one group. It also lists grants
  on disappearing paths and returns a `grantConfirmation` for that exact list.
- `POST /api/v1/workspaces/{slug}/layer-imports/{versionId}/publish` accepts a
  JSON body such as `{"days":30}`. To remove disappearing grants, include the
  `grantConfirmation` from the preview after the administrator approves the
  list. A blocked draft or stale confirmation returns HTTP 409. The window is
  1–90 days and defaults to 30.
- `PUT /api/v1/workspaces/{slug}/layer-imports/{versionId}/overlay` marks a
  published feature layer with a `kind` of `protected_area`, `civil_district`,
  `civil_block`, `civil_village`, `community` or `neighbouring_state`. The kind
  takes effect when saved and carries over when a replacement is published.
  Preserve an unmapped `zone` field with values `core` or `buffer` for protected
  areas. Alerts show every covering overlay feature.
- After HTTP 202, poll the same version's detail route. A published or retired
  upload includes `rematch` with a status and counts of detections checked,
  matches written and alerts created.

Publishing retires the previous layer version and records an audit entry in
the same transaction that saves the new version and queues the River replay.
For a hierarchy, the old rows at the selected level close when the new rows
open. Grants on surviving paths keep their existing records. Publish a
referenced parent draft before its children. A draft cannot leave current
child paths without parents. If a legacy layer supplied multiple levels,
the other levels keep their original source version.

Ingest matches using the boundaries effective when each observation was made.
The wizard's first boundary and forest uploads establish the starting
boundaries for earlier observations. A new optional level added below
an already mapped branch takes effect when published.
Previews and replay use the current boundaries and skip linked copies of the same
observation, as ingest does. River checks the fixed window ending at
publication in batches and records progress with each commit. Each batch uses
the current published layers, so overlapping jobs never restore an older
match. A match retains its first processing time and its observation-time
hierarchy, layer version IDs and overlay matches.

A newly eligible detection gets an alert and opens a workflow if it has no
alert yet. Existing alerts retain their original routing, forest class,
paths, layer versions and workflow history, even when a detection becomes
ineligible. The queue and workflow permissions use those saved alert paths.

## FIRMS backfill

Backfill fetches FIRMS standard-processing products, such as `VIIRS_NOAA20_SP` and `MODIS_SP`, for one workspace and a range of UTC days. FIRMS publishes these weeks after the near-real-time products, with better calibration and geolocation, and keeps them for many years.

- It uses the area API's date form, `/api/area/csv/{key}/{product}/{box}/{days}/{date}`, which returns the days from `date` to `date + days - 1`. The [FIRMS area API page](https://firms.modaps.eosdis.nasa.gov/api/area/) allows 1 to 5 days, so the range is split into chunks of at most 5 days.
- It first asks the [data availability API](https://firms.modaps.eosdis.nasa.gov/api/data_availability/) which days the product has. FIRMS answers a day it has not processed yet with an empty file, so days after the last available day are left out and never recorded as done.
- Each chunk is one `ingest_runs` row of kind `backfill`. A failed chunk is recorded and the next chunk still runs.
- It is safe to repeat. A run skips every day that a successful backfill run of the same workspace, source and product already covers, so it continues where an earlier run stopped. Records that are fetched again are duplicates and change nothing.

```sh
make backfill-firms FROM=2024-01-01 TO=2024-06-30                 # run here, with the saved key or FIMRA_FIRMS_MAP_KEY
make backfill-queue FROM=2024-01-01 TO=2024-06-30 WORKSPACE=demo  # queue a job for the running API
make backfill-demo                                                 # synthetic fixtures, no network
```

Backfill defaults to `VIIRS_NOAA20_SP,VIIRS_NOAA21_SP,MODIS_SP` to cover the live VIIRS satellites and keep historical Aqua and Terra coverage through `MODIS_SP`. Add `VIIRS_SNPP_SP` for historical Suomi NPP observations, including dates before NOAA-20 coverage. Set `FIMRA_FIRMS_BACKFILL_PRODUCTS` to change the default. `PRODUCTS` in Make and `-products` on the command line override it. The queued job runs on its own queue, so a long backfill never delays a poll. A job that times out or fails is retried and starts from the first unfinished day. `make backfill-demo` loads the demo workspace and reads synthetic NOAA-20 and MODIS files from [the fixtures folder](../../packages/connectors/firms/fixtures/). The second run fetches nothing. Records read from fixtures are stored under the source `demo`, like `make demo-detections`, so they never count as done for a real FIRMS backfill. A product with no fixture file fails instead of counting as an empty day.

### Same observation, two products

A satellite observation can arrive through FIRMS near-real-time and standard-processing products, and through NOAA JPSS Enterprise Fire. Every source record is kept. Later arrivals in matching products link directly to the first in `detection_links` and share its classification and alert. Each observation takes at most one record from each source/product combination.

FIRMS near-real-time and standard-processing records match within half a pixel from the same satellite and UTC minute. The NOAA and FIRMS products for each JPSS satellite match within four minutes and half a pixel. The database function `detection_copy_window()` holds the time, and tests compare the API and the publisher with it. The radius uses half the larger FIRMS pixel dimension when available, with a 187.5 m minimum. If FIRMS has no dimensions, the radius uses half the NOAA I-band along-scan dimension, with the same minimum.

Each record has at most one partner from the other source. Pairs with equal readings come first: the temperature within 0.05 K and the power within 5%. Then the closest pair comes first. A record that loses its partner takes its next choice in the same transaction, so the order of arrival does not change the pairs. When a link moves, the first record of an observation keeps its place, and a record that is alone again goes back to workspace matching. A FIRMS near-real-time record and its standard record from the same minute act as one record.

The view `detection_copy_pairs` lists each NOAA and FIRMS pair with both readings. Use `WHERE NOT same_readings` to find the pairs whose readings differ. Add a time range on `noaa_observed_at`.

### Recount the pairs of stored days

An older version kept only pairs within two minutes, and gave no second choice to a record that lost its partner. `fimra recount-copies` adds the missing pairs in the public profile, for UTC days from 27 November 2026 on. It never changes or removes an existing link. Start with the dry run, which only reads.

```sh
public_compose run --rm --no-deps -T public-api recount-copies -dry-run
public_compose run --rm --no-deps -T -v "$PWD/recount:/recount" public-api \
  recount-copies -links /recount/links.ndjson
```

The container runs as user 65534, so that user must be able to write to the `recount` folder. Each day is one short transaction that waits at most five seconds for a lock and then tries again. You can stop the command and run it again with the same file. The database triggers mark the changed days for the publisher and the fire tracking. The fire tracking checks only the last four days on its own, so run its backfill for the older days. See [the geo worker guide](../geo-worker/README.md#viirs-pass-clusters). Add `-undo` to remove exactly the links that the file names.

## Installation backfill

In the public profile, a River job fills the configured `FIMRA_INGEST_BOUNDS` once for the installation. The default request covers the fire seasons since February 2024, through the current UTC day, for `VIIRS_NOAA20_SP`, `VIIRS_NOAA21_SP` and `MODIS_SP`. The bounds are a rectangle and can include observations across the border. Workspace matching is disabled.

The job asks [FIRMS data availability](https://firms.modaps.eosdis.nasa.gov/api/data_availability/) for each product's published date range. Standard processing can lag by several months. From the day after its published end date, the job fills the gap using the matching NRT product wherever the [area API](https://firms.modaps.eosdis.nasa.gov/api/area/) still serves it. The live polls cover today and yesterday UTC. Dates absent from both archives remain unfilled and can be picked up by a later job. Queue the same range again as standard processing catches up. It imports the new SP records and keeps the corresponding NRT or NOAA aliases in `detection_links`. Count each linked primary and its aliases as a single observation. This keeps provisional NRT coverage available while allowing science queries to select SP records. Use `--products` to include historical Suomi NPP data. The default `MODIS_SP` product includes Terra for the dates it observed. [FIRMS archive notes](https://firms.modaps.eosdis.nasa.gov/download/)

### Run the job

Apply migrations, start the public API with its configured bounds and `FIMRA_FIRMS_MAP_KEY`, then run these commands from the deployed checkout. Set `FIMRA_PUBLIC_ENV_FILE` to the absolute path of the existing public Compose env file.

```sh
public_compose() {
  docker compose -p open-fimra-public --env-file "${FIMRA_PUBLIC_ENV_FILE:?}" \
    -f deploy/compose/compose.public.yml "$@"
}
public_compose up -d --build --wait
public_compose exec -T public-api fimra backfill
public_compose exec -T public-api fimra backfill status
public_compose logs --follow public-api
```

- **Start.** `fimra backfill --from 2024-02-01 --to YYYY-MM-DD --products VIIRS_NOAA20_SP,VIIRS_NOAA21_SP,MODIS_SP` overrides the defaults. Both dates are inclusive UTC dates. One archive request is active per installation. Submitting while a job is active prints that job's ID.
- **Watch.** `fimra backfill status [JOB_ID]` reports River state, next scheduled time and progress in product-days. Compare available product-days with requested product-days to see how much upstream data was unavailable or left to the live window. The estimated finish uses the observed pace and assumes no further pauses or retries. Logs include the individual chunks and the rows inserted and linked. River retains the status snapshot as long as it retains the job. Chunk history is in `ingest_runs` under `kind = 'backfill'`, `coverage_key IS NOT NULL` and `workspace_id IS NULL`.
- **Pause and resume.** Run `public_compose exec -T public-api fimra backfill pause` or replace `pause` with `resume`. Pause lets an in-flight chunk finish. It leaves the live queues running. Restarting the API also preserves checkpoints. After a hard stop, allow up to an hour for River to reclaim an interrupted job. To recover after retries are exhausted, queue the same request again. If the configured bounds change, queue a new request for those bounds.

Each area chunk covers up to five UTC days. Its detection batches and success checkpoint commit together. Successfully covered days are skipped even when a new request overlaps them. Isolated chunk failures are recorded and retried with backoff in a later pass. A 429 yields the archive queue for at least ten minutes or the server's longer `Retry-After`. Live polls run on their own queue. `FIMRA_FIRMS_BACKFILL_BUDGET` is the archive share per ten minutes, accepts 25–4,500 and defaults to 1,500 estimated transactions. It paces requests at five units per product-day and five units per availability lookup, keeping room for polling and other processes on a shared staging key. NASA's actual charge varies with request size. Use a dedicated key for production. [FIRMS transaction examples](https://firms.modaps.eosdis.nasa.gov/content/academy/data_api/firms_api_use.html)

### Capacity estimate

For the default India box and roughly 1,030 days, allow about 625 area requests plus availability lookups. At five budget units per product-day, a full pass uses about 15,500 estimated transactions and takes at least 1 hour 43 minutes in pacing. Allow roughly 2–3 hours for the initial pass with healthy upstream responses and database writes. Budget for 1.5–4 million detections and roughly 1.5–4 GiB of steady-state PostgreSQL data and indexes, plus space for WAL, backups and later SP arrivals that link to stored NRT records. The row estimate extrapolates NASA's example of about 850 NOAA-20 detections per day for a larger South Asia box across both VIIRS satellites and MODIS, with room for seasonal variability. A synthetic monthly partition used about 705 bytes per row including indexes. The disk estimate rounds up to about 1 KiB per row for fuller source records and links. The job keeps a single area response in memory and writes batches of up to 2,000 rows. Detection months prune time queries, the GiST index serves spatial bounds, and the source/satellite/time B-tree serves per-satellite analyses. [NASA area API example](https://firms.modaps.eosdis.nasa.gov/content/academy/data_api/firms_api_use.html#api-area)

## NOAA VIIRS Enterprise Fire ingestion

Set `FIMRA_NOAA_NODD_ENABLED=true` to start the River poller alongside FIRMS. It is off by default. `FIMRA_NOAA_NODD_POLL_INTERVAL` defaults to `5m` and accepts durations from `1m` to `30m`. `FIMRA_NOAA_NODD_SATELLITES` defaults to `n20,n21` and can be set to either satellite alone. The API reads anonymously from the public NOAA buckets. No access key or geo worker is needed.

Set `FIMRA_NOAA_NODD_POLL_WINDOWS` and `FIMRA_NOAA_NODD_POLL_IDLE_INTERVAL` together to use a daily UTC schedule. Set the windows to the hours your area's satellite passes arrive. For example, `08:00-10:00,20:00-22:00` defines two windows. Starts are inclusive, ends are exclusive, and windows can end at `24:00` or wrap midnight. Windows cannot overlap. The existing poll interval applies inside the windows. The idle interval applies outside and must be at least as long as the poll interval and at most `30m`. Scheduled ticks use the active interval's UTC grid. On startup or a leader change, River waits for the next grid tick. Leaving both settings empty keeps the flat cadence with a startup poll.

Each poll lists the last six hours of observations, across UTC days as needed, so late or retried files in that window can be picked up. The poller checks the swath bounds when available and filters fire pixels to the installation coverage. Workspace classification and alert rules run on the stored points. A valid empty swath is a successful fetch. A download or decode error fails that product's poll and preserves records from successfully decoded granules. The next poll retries the failed granule until it leaves the window. Feed-health history remains visible when polling is turned off.

NOAA records use `noaa_nodd` with product `VIIRS_NOAA20_EFIRE` or `VIIRS_NOAA21_EFIRE`. The source key combines the satellite, granule start and native line/sample indices. The observation timestamp is the granule start because the sparse pixel table supplies no per-pixel acquisition time. The fire mask supplies the stored confidence class (7 low, 8 nominal, 9 high). Other mask values leave confidence unknown. The raw record retains `FP_Confidence`, including fill values or any valid percentage, as source evidence. Scan and track come from the 375 m I-band geometry at `FP_Sample`. The reported `FP_PixelArea` stays in raw as the fire radiative power reference area, along with the other native pixel fields and S3 object metadata. [NOAA VIIRS I-band fire ATBD, section 2.3.2.10 and Table 2-2](https://www.star.nesdis.noaa.gov/atmospheric-composition-training/documents/VIIRS_AF_Iband_ATBD.pdf) · [Connector notes and geometry](../../packages/connectors/README.md#noaa-viirs-i-band-enterprise-fire)

Run `make noaa-nodd-test-integration` on a migrated database. The test uses a fake public bucket and synthetic NetCDF4 granules.

## Copernicus Sentinel-3 ingestion

Set `FIMRA_CDSE_ENABLED=true` to poll Sentinel-3A and Sentinel-3B alongside FIRMS. The connector is off by default. `FIMRA_CDSE_POLL_INTERVAL` defaults to `10m` and accepts durations from `1m` to `30m`.

Set `FIMRA_CDSE_POLL_WINDOWS` and `FIMRA_CDSE_POLL_IDLE_INTERVAL` together to use the [same UTC window rules as NOAA](#noaa-viirs-enterprise-fire-ingestion). Set the windows to the hours your area's satellite data typically reaches the catalogue. The existing CDSE interval applies inside the windows, and the idle interval applies outside. Leave both settings empty to keep the flat cadence with a startup poll.

Give the API CDSE S3 credentials as `FIMRA_CDSE_S3_ACCESS_KEY` and `FIMRA_CDSE_S3_SECRET_KEY`. Either key can instead be read from a mounted secret file using the corresponding `_FILE` variable. Mount these files from the installation’s encrypted secrets store in production. Use absolute paths with `make api-run`. CDSE keys have expiration dates. The public OData catalogue needs no credentials, and requests for the CSV go to the CDSE S3 endpoint. [CDSE S3 setup](https://documentation.dataspace.copernicus.eu/APIs/S3.html).

The first poll looks back 24 hours by catalogue publication time. Later polls continue from the last successful window for that installation coverage and product, with a 30-minute overlap for late catalogue entries. Catch-up is bounded to 30 days and depends on the near-real-time archive retaining the files. The poller checks granule footprints against the installation coverage before downloading. Empty responses and empty CSVs count as successful polls. A failure keeps the cursor in place. Valid granules can still be ingested from a partial poll.

Records use source `cdse` and products `SLSTR_S3A_FRP` and `SLSTR_S3B_FRP`. Only near-real-time editions are polled. The native key uses satellite, sensing granule start, pixel acquisition time and exported coordinates. This makes replay and unchanged pixels in rebuilt NR granules idempotent. The raw record stores the CSV fields, native ID, catalogue ID, object key and ETag, processing baseline, sensing interval and CDSE publication time. [Product choice and measured delay](../../packages/connectors/README.md#copernicus-sentinel-3-slstr).

Sentinel-3 pixels corroborate detections from other satellites as separate observations. Alerts from those detections join an eligible open incident under the workspace's existing spatial and temporal rules (defaults of 1.5 km and 24 hours). Each eligible recipient gets one new-alert notification per channel for that incident. A newly eligible recipient can receive a notification under the normal routing rules.

Both Sentinel-3 products appear in feed health. The existing `firstSeen` metric measures time from pixel acquisition to fetch. For CDSE, `processing` measures time from catalogue publication to the workspace match.

Contains modified Copernicus Sentinel data [year of observation].

## Meteosat-9 fire watch

Enable the LSA SAF job with `FIMRA_LSASAF_ENABLED=true` and a registered `FIMRA_LSASAF_USERNAME`. Supply either `FIMRA_LSASAF_PASSWORD` or a mounted secret at `FIMRA_LSASAF_PASSWORD_FILE`. Basic Auth stays in the HTTPS request header. Auth and transport errors report the operation or HTTP status without exposing credentials. Polling defaults to five minutes via `FIMRA_LSASAF_POLL_INTERVAL` (1–15 minutes). The worker checks the last 24 hours of UTC slots once for the installation. It retries missing or unreadable files inside that window and skips validated files for the same coverage, including valid empty scans. Workspace watches reference the stored footprints. Overlapping workspaces can watch the same pixel and apply their persistence and duty alert rules independently. Pixels inside installation coverage can be stored without a workspace watch.

Set `FIMRA_LSASAF_POLL_MINUTES` to distinct minutes from `0` to `59`, such as `34,44,54`, to poll at those minutes each UTC hour. The earliest minute is the main probe. A later probe skips the network if the prior probe in that hour completed and the scan manifest contains validated scans for the current coverage at `:00` and the preceding `:45`, `:30` and `:15`. If the batch is incomplete or the prior probe failed or no earlier probe ran, the probe runs the usual 24-hour recovery. On startup or a leader change, River waits for the next configured minute. Leave the setting empty to keep the flat cadence with a startup poll.

A footprint intersecting the workspace and its forest or near-edge buffer can open a **Possible fire · Meteosat · ~4 km** watch. Footprint size varies with viewing angle. The control-room watch stores every intersected beat, the provider's FRP and confidence, and the source record. Only a known heat-source polygon covering the entire footprint excludes the hit automatically. A hit never means the entire pixel is burning. A valid scan without a hit contributes to the scan sequence without clearing a watch.

By default, two hits in the same grid cell across three consecutive validated 15-minute slots raise one triage alert for duty review. Set `FIMRA_LSASAF_PERSISTENCE_HITS` and `FIMRA_LSASAF_PERSISTENCE_SCANS` to require 2–8 hits in up to eight slots. The latest hit must be within two hours; catch-up files beyond that are retained without issuing new duty alerts. The triage alert bypasses automatic assignment and coarse alerts cannot issue field push notifications. Scoped control-room reviewers can read up to 200 recent unresolved footprints through `GET /api/v1/workspaces/{slug}/possible-fires?hours=24`, also used by the map and watch list. Clients can opt in to coarse duty alerts in the alert API with `includePossibleFires=true`. Their point coordinates are null and their geometry is available from the footprint endpoint. The point tiles, GIS link and location exports continue to carry precise observations.

A routed FIRMS, NOAA NODD or manual observation can confirm a watch when its point is inside the footprint and its observation time is within two hours of a matching scan. Ambiguous candidates stay separate. If the precise alert arrived first, the watch links to it. If persistence already created a duty alert, the point replaces the coarse location on the same alert and the workflow and original evidence remain. Repeated Meteosat scans and independent data are recorded separately from same-observation FIRMS/NOAA aliases.

Feed health reports the latest valid scan (including empty scans), expected-but-missing slots over the last day after a 45-minute publication allowance, and slot-to-first-listing P50/P95 over seven days. Initial catch-up can raise those listing times because they measure when this installation first saw the slot. The shared FIRMS latency metrics also report observation-to-fetch and observation-to-match for fire detections from comparable polls. Startup catch-up, retries of previously listed files, and polls after an outage can establish new baselines. The source is delayed after 45 minutes without a scan and quiet after 90 minutes; transport failures use the workspace's normal failure threshold.

Migration 46 merges historical workspace copies and retains a mapping from their old detection IDs to the shared IDs. Take a database backup before applying it. An installation with shared Meteosat data must restore its version 45 backup to roll back this migration.

Credit **EUMETSAT LSA SAF**, MSG-IODC FRP-PIXEL (**Demonstration**), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Footprints are derived from the product grid. See the [product catalogue](https://lsa-saf.eumetsat.int/en/data/products/fire-products/) and [Wooster et al. (2015), doi:10.5194/acp-15-13217-2015](https://doi.org/10.5194/acp-15-13217-2015).

## Source poll retries and backoff

FIRMS, NOAA NODD, CDSE and LSA SAF retry a request once after a DNS,
timeout, connection or interrupted-response error, or HTTP 429 or 5xx.
The retry waits 250–500 ms, or longer if the upstream sends `Retry-After`.
It uses the remaining poll budget. Other HTTP statuses, decoding failures
and database errors surface on the first attempt.

After two consecutive transient attempts, workers in the same API process
share a cooldown. DNS failures share a gate across all four feeds. Other
transient failures are tracked per upstream hostname. The delay grows from
roughly one minute to two and four minutes, capped at five, with jitter.
An upstream `Retry-After` can start the cooldown sooner and extend it up to
the same cap. When the delay expires, one request probes the dependency.
Recovery resumes the normal rolling windows, and the CDSE checkpoint
advances on successful polls.

Migration 81 adds `ingest_runs.error_class` and the `skipped` status. A
backoff skip records `error_class = 'backoff'` and has no fetch timestamp.
Feed health shows it as `lastRunStatus = "skipped"` when it is the latest run.
It leaves the failure count and last successful fetch time unchanged.
An empty successful fetch still records `succeeded`. Failed multipart polls
can still store the objects they retrieved successfully.

## Feed health

`GET /api/v1/workspaces/{slug}/feeds` takes a bearer token. Only a role at the root of one of the workspace's hierarchies, such as the state administrator, may see it. Anyone else, and any unknown workspace, gets 403.

It lists installation polls and the workspace’s legacy polls by source and product. Workspace observation ages use observations in the workspace area. The database views `installation_feed_health` and `installation_feed_satellites` show the last successful poll, newest observation and delay for the installation. Disabling a FIRMS product removes it from monitoring and the next check resolves its open health alerts. Backfill and file imports do not affect live feed health.

| Field | Meaning |
|---|---|
| `status` | `healthy`, `delayed`, `quiet` or `failing`, from the thresholds below |
| `lastRunAt`, `lastRunStatus`, `lastError` | The latest poll and how it ended. Connector credentials are redacted from fetch errors. |
| `lastSuccessAt` | When the latest successful poll's response arrived |
| `latestObservationAt`, `delaySeconds` | The newest observation the feed has returned in the last 90 days, and its age |
| `failuresLast24h` | Failed polls in the last 24 hours |
| `processing` | Comparable detections matched in the workspace and first seen by live polls in the last 7 days, the 95th percentile of their estimated publication-to-match time in seconds, and the share within 20 minutes |
| `latency` | Per satellite and `windowHours` (24 or 168), `firstSeen` and `matched` each give `count`, `p50Seconds`, `p95Seconds` and `maxSeconds`. A metric with zero samples has null percentiles and max. |
| `firstSeen` | Record count, median and 95th percentile in seconds from acquisition to the fetch that first stored the record in the last 7 days. Linked source records are included and attributed to their inserting poll. |

The response also has `thresholds`, the `fireSeason` with `inSeason`, and `openAlerts`.

| Status | When |
|---|---|
| `failing` | No successful poll for 60 minutes |
| `quiet` | Polls work, but the newest observation is over 36 hours old: two missed daytime passes |
| `delayed` | The newest observation is over 18 hours old: one missed daytime pass, plus the few hours FIRMS takes to publish |
| `healthy` | Otherwise |

A new feed's age counts from its first poll. A workspace can change the thresholds and the fire season in its settings:

```json
{"feedHealth": {"failingAfterMinutes": 60, "delayedAfterHours": 18, "quietAfterHours": 36,
                "fireSeason": {"start": "11-01", "end": "06-30"}}}
```

The default fire season is 1 November to 30 June in India Standard Time. It is the national forest fire season. It covers the early fires of the dry deciduous forests of central and southern India and the late fires of the Himalayan pine forests in May and June. Forest fires are rare in the monsoon months, so a quiet feed is expected then. Invalid settings are logged and the defaults are used, so a typing mistake cannot switch alerts off.

### Feed-health alerts

A River job checks every workspace's feeds every five minutes. When a feed is `quiet` or `failing` in fire season, it records an alert in `feed_health_alerts`. There is at most one open alert per workspace feed: while the problem continues, the check updates that alert's status and last check time. When the feed is `healthy` or `delayed` again, the check resolves the alert. Outside fire season no new alert opens, and an open alert stays open until its feed recovers. Notifications are sent from these alerts in a later slice. `make feed-health` runs the check once and prints each feed.

### Processing time

The release gate asks that 95% of newly published FIRMS records are processed within 20 minutes. FIRMS supplies the observation time. The run that first inserts a detection records `fetched_at` after reading the response. The detection refers to that run, and the workspace match records `matched_at` when it was written. The gate uses the time from the previous comparable fetch to the match as an upper estimate of publication-to-match time.

The source latency windows use first-seen time to select observations. They measure time from observation to the first fetch that contained the detection, and from observation to the first match written for this workspace when one exists. They count individual detections, so one satellite pass can contribute multiple samples. Aqua and Terra are reported separately even though they share a product. First-seen delay includes polling and is an upper bound on time to publication. Polls that return no hotspots still establish a comparison for the next poll, but they cannot prove that FIRMS processed an overpass.

The first successful poll for a request after startup, a failed fetch, a missed installation poll, a key or bounds change, or a gap longer than two configured intervals establishes a baseline. Its detections still ingest, but their unknown time of publication makes them backlog for these metrics. Older runs recorded before comparable fetches were tracked are also excluded. A subsequent successful poll with the same request and a recent baseline contributes samples.

## Database queries

Regenerate the checked-in Go queries from this directory after editing `queries.sql`:

```sh
go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate
```

The role query starts from the signed-in user's ID. The tile query checks grants and reads matches in one SQL statement. `ingest.sql` saves and links detections. `ingest_match.sql` builds workspace snapshots and routes new alerts. `feeds.sql` gathers the facts behind each workspace feed status.

## Alert queues

A workspace gets one new alert per matched detection inside forest or near its edge. The alert links to the match and keeps a copy of its hierarchy snapshot. Inside forest goes to the covering beat. Near-edge detections go to edge review by default. To route future near-edge detections straight to the beat, set the workspace column `review_near_edge` to false. A shared boundary, overlapping beats or a missing beat sends the alert to triage. Replaying a feed keeps the original assignment.

Use a bearer token with `GET /api/v1/workspaces/{slug}/alerts`. Results are newest first by observation time, then by alert ID. A page contains `items`, `canReview`, per-queue `counts` and, when another page exists, `nextCursor`. Counts include all visible rows matching the time, class, status and path filters. Queue and cursor apply only to the rows. Missing counts mean zero. Each row has the same place fields as a map tile, except that `places` is a JSON object rather than text.

| Parameter | Accepted values |
|---|---|
| `queue` | `unit`, `edge_review`, `triage` |
| `status` | A step slug from the default or workspace template, such as `acknowledged` |
| `hours` | Past 1–720 hours, default 168 |
| `class` | A detection forest class |
| `unitPath` | A whole path prefix, such as `ds.c1.d1` |
| `detection` | A detection ID, for selecting a point from the map |
| `incident` | An incident ID, for listing its members. The time window does not apply. |
| `limit` | 1–200 rows, default 100 |
| `cursor` | URL-encoded `nextCursor` from the previous page |

Use the row's `id` with `GET /api/v1/workspaces/{slug}/alerts/{id}`. Details are available for older alerts outside the list's time window. The `detection_id` identifies the corresponding map point. Each row also has `incident_id`, the incident the alert belongs to, or null for an alert created before incidents. Add `incident={id}` to list an incident's member alerts that you can see, whatever their age.

A grant covers the same matched paths as it does on the map. Sections 5.3 and 6 of the plan leave review with officers responsible for that area. For the review queues, the **covering grant itself** must be at division level or above in its own hierarchy. A root grant sees every queue in the workspace, including points without a path. In a hierarchy without a division level, only a root grant qualifies for review. A caller without a workspace grant gets 403. A hidden or missing alert detail returns 404.

### Dispatch and duty

An alert includes `dispatch_lead`, `dispatch_support` and `original_dispatch`.
The original decision records the matched units, the selected rule and its
boundary versions. It stays with the alert after a handover. The alert has no
lead until reviewed if two matching rules have the same highest priority, or
if the winning rule's lead is unavailable at the point. When no rule
matches, the workspace uses its existing beat and review routing.

A covering review officer can use `GET /alerts/{id}/assignment` under the
workspace URL to list eligible units. `POST` to the same URL with
`{"unitId":"42","reason":"Crew already at the site"}` assigns from review or
hands a routed alert over to a new lead. Once a lead is assigned, its
covering officers can use `GET` and `POST /alerts/{id}/support` with the same
fields to request help from another unit. The receiving area gets access to
the alert and sees the reason in `support_requests`. Changes are recorded
in the audit log. The same request can be retried by its author while they
still have permission.

Root administrators can list and add rules at `/settings/dispatch-rules`.
A rule takes a `name`, integer `priority`, `effectiveFrom`, optional
`effectiveTo`, a `leadUnitId` and optional `supportingUnitIds`. Supply
`overlayLayer` with the layer slug to match a dated overlay. Add
`overlayCode` to select a feature or `overlayZone` to select `core` or
`buffer`. A rule without an overlay applies where its lead unit covers the
point. The highest priority wins, based on the observation time. The end
of the effective window is excluded. Unit IDs identify current units when
setting up the rule. The system resolves those paths to dated unit versions
when routing. To end an active rule early, send a future `effectiveTo` to
`PUT /settings/dispatch-rules/{id}/end`. Earlier observations keep the
rules in force at their observation time.

Root administrators can schedule and cancel coverage in **Settings →
Duty roster** or at `/settings/duty`. `GET` lists shifts and eligible
members and units. `POST` takes `name`, `kind` (`control_room`, `squad`
or `watcher`), `startsAt`, `endsAt`, `memberIds` and `unitIds`.
Use timestamps with a time zone. `DELETE /settings/duty/{id}` cancels a
scheduled or active shift. The selected units define the service area. A
control room grants officer access at division level or above. Squads and
watchers get field access. Duty access starts at the start time and ends at
the end time or cancellation. Home assignments remain in place. Files
prepared with duty access require the same coverage when downloaded.

## Alert workflow

An alert has one workflow instance. Its current step and entry time live there so the queue and the detail panel read the same state. The list and detail return the step slug in `status`, its label in `step_label`, its time in `step_time`, and an `overdue` flag. The alert insert trigger opens the instance and records New in the same transaction, including for backfills. Existing alerts start at their original creation time. A workspace template takes precedence over the shared default for new alerts.

| Covering grant | Default actions |
|---|---|
| Field staff | Acknowledge, send a team, record arrival, control and extinguish the fire, and record first and final report steps |
| Division officer at division level or above | All field actions, location exceptions, verification, closure and other outcomes |
| State admin | All moves in the template on visible alerts |

Each move uses the alert's matched hierarchy paths and queue access rules. An officer grant outside those paths gives no extra rights. Closed, false alarm, duplicate, controlled burn and not reachable end the workflow. First report and final report record that the form is pending. A step with an assigned form needs its submission before the alert moves on. See [Forms and field reports](#forms-and-field-reports).

Use `GET /api/v1/workspaces/{slug}/alerts/{id}/history` for ordered `entries` and the caller's allowed `moves`. Entries include the actor's display name, event time, location when available, note, any location exception and whether a report is pending. New is a system event at the detection point. Later entries identify the user by ID in storage. Staff names are only returned to a caller who can see the alert.

Post to `/api/v1/workspaces/{slug}/alerts/{id}/steps` with a bearer token and a JSON body, for example:

```json
{
  "step": "reached_site",
  "location": {"latitude": 16.4187, "longitude": 86.2975},
  "note": "Team is on site.",
  "clientId": "field-phone-42",
  "clientTime": "2026-11-25T10:15:00Z"
}
```

Reached site, controlled and extinguished need a point within the workspace's `workflow_radius_metres` (default 1,000 metres). An eligible officer can supply a nonblank `reason` for a missing or distant location. Other steps accept an optional location. A missing point stays empty. Notes are optional. The log and audit row are written together.

The response contains the log ID, step and event time. An optional client ID identifies one request per alert. Retrying the same request as the same user returns its original receipt. Reusing the ID for different details returns 409. An optional client time needs a client ID and must fall between the preceding step and server time. The server keeps its own recording time as well. An unavailable move returns 409, a disallowed role returns 403, and a missing or distant required point returns 422.

The earliest time limit on a current step's outgoing transitions determines when an alert is overdue. The default allows 30 minutes to acknowledge, an hour to send a team, two hours to reach the site, 24 hours for a first report, 72 hours for a final report and 24 hours each for verification and closure. Control and extinguishing have no default time limit. The SQL view `alert_response_times` measures time from alert creation to the first acknowledgment, team sent, arrival, control and extinguishing recorded in the log, and from the satellite observation to alert creation. Missing milestones stay null.

## Incidents

Alerts that lie close together in space and time join one incident (PLAN.md section 5.3). An incident has its own workflow, and its member alerts keep theirs.

### Grouping rule

A new alert joins an open incident when it lies within the workspace's distance of **any** member and its observation time is within the time window of that same member, before or after. An incident is open until it reaches a final step, such as Closed or False alarm, or until it is merged. A fire next to a closed incident starts a new incident.

| Setting | Default | Accepted |
|---|---|---|
| `distanceMetres` | 1,500 metres: four VIIRS pixels, or one and a half MODIS pixels, so neighbouring pixels of one fire join while fires in separate valleys usually do not | 100 to 20,000 |
| `windowHours` | 24 hours: a fire seen on one day's passes joins the same fire seen on the next day's passes | Whole hours from 1 to 168 |

The rule lives in the workspace settings as `{"incidents": {"distanceMetres": 1500, "windowHours": 24}}`. A value outside the accepted range falls back to its default, so a typing mistake cannot switch grouping off. A state administrator at the workspace root can read it with `GET /api/v1/workspaces/{slug}/settings/incidents` and replace it with `PUT` and the same two fields. The answer also gives the `defaults`. Changes apply to alerts created afterwards and are audited. Existing incidents keep their members.

### Merging

An alert that is close to members of two or more open incidents merges them. The incident with the earliest member observation continues, with the lowest ID breaking a tie. The others get `merged_into` pointing to it and take no more steps or members. Their own timelines stay readable. Each member keeps the incident it first joined, and the merge is recorded in the audit log.

### Deterministic and safe to repeat

Grouping runs in the database transaction that creates the alerts, in a trigger after the alert insert, like the workflow and notifications. The alert and its incident are saved together or not at all, so no background job can miss an alert or group it twice. Within one statement, new alerts are grouped in order of observation time, then alert ID. Ingest, backfill and re-matching take a lock for each workspace first, so two transactions never group nearby alerts at the same moment.

Only a new alert changes incidents. A replayed feed creates no alert, and a re-match keeps every existing alert, so neither changes any incident. The distance and time tests are symmetric and an alert that bridges incidents merges them, so membership does not depend on the order in which alerts arrive, except where an incident was closed in between. Alerts created before this change have no incident.

### Who sees an incident

You see an incident when you may see at least one of its member alerts under the alert queue's rules: the alert's saved paths and, for review queues, a covering grant at division level or above. Every count, time, place, map bound and member list in the answer covers only the members you can see. A merged incident is visible to the same people as the incident it merged into. The timeline is shared by everyone who can see the incident. The incident's New entry has no location, because its first member may be in a unit that some viewers cannot see. Detection tiles carry no incident data. Alert exports add `incident_id`.

### Endpoints

All need a bearer token and a role in the workspace. Without a role you get 403. An incident you cannot see, or one that does not exist, gets 404.

- `GET /api/v1/workspaces/{slug}/incidents` lists incidents newest first by their latest visible member, then by ID. It accepts the alert queue's `hours`, `queue`, `class`, `unitPath`, `status`, `limit` and `cursor`. The time window keeps incidents with a visible member observed in it. Queue, class and unit path keep an incident when any visible member matches. Status is the incident's own step. The answer has `items`, `total` and, when there is another page, `nextCursor`.
- `GET /api/v1/workspaces/{slug}/incidents/{id}` reads one incident, including a merged one, whatever its age.
- `GET /api/v1/workspaces/{slug}/incidents/{id}/history` returns the incident's `entries`, your allowed `moves` and `mergedInto`. Each entry also has `alertsMoved`: how many of the alerts you can see moved with that step.
- `POST /api/v1/workspaces/{slug}/incidents/{id}/steps` takes the same body as an alert step and answers with the log ID, step, time and `alertsMoved`.

| Field | Meaning |
|---|---|
| `id`, `created_at` | Incident ID and when it opened |
| `status`, `step_label`, `step_time`, `overdue`, `terminal` | The incident's current workflow step, as for alerts |
| `merged_into`, `merged_at` | The incident this one merged into, and when. Null for an incident that continues. |
| `alert_count`, `queues`, `classes` | Visible members, and their counts by queue and forest class |
| `first_observed_at`, `last_observed_at` | Earliest and latest visible member observation, in Unix seconds. `last_observed_time` is the latest as text, for the cursor. |
| `beat_names`, `division_names` | Distinct beat and division names of the visible members |
| `bounds` | `[west, south, east, north]` of the visible members, in degrees |

### Incident workflow

An incident opens at New with the workspace's workflow template, the same one its alerts use. Moves on an incident use your roles on its visible members: a field grant that covers one member allows field steps, and an officer grant at division level or above on a member allows officer steps. A field step needs a location within `workflow_radius_metres` of one of the members you can see, or an officer's reason.

Acting on the incident moves its members. Each member alert that you could move the same way, from its own current step, gets its own log entry with your user, time, location, note and reason, and a link to the incident's entry. Other members stay where they are: alerts you cannot see, alerts already at a final step, and alerts that are behind or ahead of the incident. Those can be moved on their own, as before, until they catch up. Moving an alert on its own never moves its incident. A member's alert history shows `incidentId` on the entries its incident recorded. Response times, the dashboard and overdue checks keep using each alert's own log. A client ID identifies one request per incident, as for alerts. A merged incident refuses new steps with 409.

### Incident response

New workspaces use version 2 of the shared default workflow. Existing workspaces can enable it under **Settings → Incident response**. This copies matching form assignments for new alerts. Each existing alert or incident keeps the template version it started with.

- `POST /api/v1/workspaces/{slug}/fire-intake` records a report. Send a UUID `id`, `source` (`phone`, `radio`, `staff` or `public`), `observedAt`, `latitude`, `longitude` and optional `note`. The API saves a source record and returns `alertId` and `incidentId`. Officers can give an open `incidentId` to link the report directly. With no ID, the grouping rule applies.
- `POST /api/v1/workspaces/{slug}/incidents/{id}/membership?preview=true` previews a merge (`operation: merge` and `targetId`) or split (`operation: split` and `alertIds`). Save using the same request with the preview key and a reason. The response gives the original and destination IDs and the moved alert IDs. The alerts retain their individual workflows.
- Extended step requests accept `actualAt` and `estimatedAt`. For `team_sent`, the estimated time is the required arrival estimate. Flash updates and repeated updates take a `response` with `status` and optional `estimatedExtent`, `threats`, `helpNeeded` and `nextContact`. Repeated updates keep the current milestone. Reopening requires an officer and a reason. History and receipts include the original reported times and server sync time.
- `GET` and `PUT` on `/api/v1/workspaces/{slug}/settings/incident-response` read and replace season targets. A target has inclusive UTC dates (`from` and `through`), the preceding workflow `step`, `targetMinutes` and an optional later `escalationMinutes`. Outside those dates, the workflow default applies. Notification rules can route `incident_overdue` and `incident_escalated` separately. Each level is recorded once per milestone.

Run `make demo-incident-response` on a seeded development database to replay intake, a later satellite alert, a merge, a split and a reopening with fictional records.

## Forms and field reports

Forms use the [form format](../../packages/form-schema/SPEC.md). The API checks every form file with the Go validator in `packages/form-schema`, so it accepts exactly what the web designer and the phone accept.

A form belongs to a workspace. Each version is a draft until it is published. A published version never changes: the database refuses any change to it or its deletion, and keeps the exact text that was published. To change a published form, add a version with a higher number.

A workspace administrator at the root of the hierarchy manages national and state forms. A division form can also be managed by a supervising officer whose unit holds the form's unit. Anyone with a role in the workspace can read published versions. Drafts are hidden from everyone else. Versions show `submissionCount`, the number of reports filled in on them, to the people who manage the form.

| Request | What it does |
|---|---|
| `GET /api/v1/workspaces/{slug}/forms` | Lists forms with their versions and assignments |
| `POST /api/v1/workspaces/{slug}/forms` | Adds a draft from a form file in the body, or from a form file with its template settings (see [Templates](#templates)). Its `id` names the form and its `version` must be higher than every existing version. Returns 201 and a `Location` header. |
| `GET /api/v1/workspaces/{slug}/forms/{form}/versions/{version}` | Returns a version with its `definition`, `columns`, `status` and flat `views` |
| `PUT /api/v1/workspaces/{slug}/forms/{form}/versions/{version}` | Replaces a draft. A published version gets 409. A plain form file keeps the draft's template settings; a file with its settings replaces them. |
| `POST /api/v1/workspaces/{slug}/forms/{form}/versions/{version}/publish` | Publishes a draft and creates its flat views. Publishing again returns the same version. |
| `PUT /api/v1/workspaces/{slug}/forms/{form}/assignments/{step}` | Assigns a published version to a workflow step, with `{"version": 1}`. Add `"hierarchy": "territorial"` and `"unitPaths": ["ds.c1.d1"]` to use the form only under those units. |
| `DELETE /api/v1/workspaces/{slug}/forms/{form}/assignments/{step}` | Takes the form off the step |

### Templates

Forms come in three levels ([PLAN.md section 5.4](../../PLAN.md#54-workflow-forms-and-field-reporting)):

| Level | Who manages it | What it extends |
|---|---|---|
| `national` | Arrives as a template file from a national body. A root administrator adds it, and it is published at once, so it is never a draft here and never changes. | Nothing |
| `state` | A root administrator | A published national template, or nothing |
| `division` | A root administrator, or a supervising officer for the division | A published state form, always |

To give a level, the unit of a division form, the version it extends or template rules, send the form file inside an envelope:

```json
{
  "level": "state",
  "extends": {"form": "first-report", "version": 1},
  "template": {"allowExtension": true, "locked": ["demo_state"]},
  "definition": {"formatVersion": 1, "id": "demo-first-report", "version": 1, "...": "..."}
}
```

A division form adds `"hierarchy": "territorial", "unitPath": "ds.c1.d1"`: a current unit below the top. A form keeps its level and unit for all its versions. Each version records the version it extends in `extends` (and `extendsVersionId`), so a new version can extend a newer template.

`template` says what the version allows the forms one level down: `allowExtension` lets them extend it, and `locked` lists section and item keys they must keep. A locked section, group or repeating group locks everything inside it. Division forms cannot be extended. A version keeps the locks of the template it extends as well as its own, so a division form keeps the national parts of its state form. The rules are frozen with the version.

When a draft is saved and again when it is published, the API compares it with the version it extends. Every locked part must be there, unchanged and inside the same section or group. The shared lists and stages that locked parts use must be unchanged too. Unlocked parts can change or go, and new sections and questions can be added outside locked parts. A form that breaks a lock gets 422 with one sentence per problem, such as `Field "crew_size" is locked by the template it extends and cannot be removed.` The web designer runs the same checks as the form changes, with the same messages. The database also refuses a version that extends a draft, a form in another workspace, a form that is not one level up, or a template that does not allow extension.

A division form can be assigned only under its own unit: the assignment needs its hierarchy and unit paths at or below the unit that owns it. Assignment stays with the root administrator.

Submissions record the exact version they were filled in on, so a report filled in on a national template keeps showing with that template's version after the state extends it.

A form that does not pass the validator gets 422 with the validator's messages in `problems`. Each form has at most one version at each step; assigning another version replaces it. The step belongs to the workflow template that new alerts in the workspace use. A form with stages can be assigned only at the workflow step of one of its stages, and is filled in there up to that stage.

### Reports on workflow steps

A step with an assigned form needs a submission of that form before the alert can leave the step. Moving on without one gets 422, for example "Submit the First report form before leaving this step." A submission counts until an officer returns it. A move to a final step, such as false alarm or duplicate, never needs a form. A step without an assigned form works as before, so the default workflow needs no forms. An incident's move takes along only the member alerts that have the forms their current step needs.

`GET /api/v1/workspaces/{slug}/alerts/{id}/forms` lists the forms assigned to the alert's workflow, with `submitted` and `requiredNow` for each, and the alert's current `step`. An assignment limited to unit paths applies when the alert's matched units lie under one of them.

### Submissions

Post to `/api/v1/workspaces/{slug}/alerts/{id}/submissions`:

```json
{
  "id": "5ca1ab1e-0000-4000-8000-0000000000a1",
  "form": "first-report",
  "version": 1,
  "step": "first_report",
  "values": {"reached_at": "2026-03-15T14:30:00+05:30", "fire_status": "controlled"},
  "deviceTime": "2026-03-15T14:45:00+05:30",
  "location": {"longitude": 86.2975, "latitude": 16.4187}
}
```

The phone makes the `id`, a UUID in small letters, so it can retry safely. The same request from the same user returns the first receipt with 200; another request with that ID gets 409. `step` can be left out when the form is assigned to one step only. The alert must have reached the step. Any published version of the assigned form is accepted, because a phone that was offline may still have an earlier one. The submission records the version, the alert, the incident the alert belongs to at the time, the user, the device time, the server time and the location.

The server checks the values against the form version (form format, sections 8 to 13): types, required questions, `requireWhen`, conditions, text lengths and patterns, number limits and decimal places, dates in the future, choices and cascading lists, the number of choices, files and entries in repeating groups, and GeoJSON shapes. Photos, signatures and files must be attachments uploaded for the same alert; photos and signatures must be images, and files must match `accept` and `maxSizeMegabytes`. Problems come back with 422 in `problems`, one plain-English sentence each. Answers to hidden questions and later stages are not kept. The server works out calculated fields and fills in values from the alert itself, ignoring what was sent for them.

`GET /api/v1/workspaces/{slug}/alerts/{id}/submissions` lists an alert's submissions and `GET /api/v1/workspaces/{slug}/submissions/{id}` returns one. For an alert submission, anyone who can see the alert can read and submit, using the same grants and queue rules as the alert queue. Others get 404. Both answers add `canApprove`, which is true for a supervising officer on the alert.

`GET /api/v1/workspaces/{slug}/submissions` lists the submissions you can see, newest first by the time the server received them. It accepts the alert queue's `hours`, `queue`, `status` (the alert's current step), `class`, `unitPath`, `limit` and `cursor`. The time window is when the report arrived. Add `form` for one form, `decision` for `pending`, `approved` or `returned`, and `alert` for one alert's reports whatever their age. A page has `items`, `counts` by decision for every matching report and, when there is another page, `nextCursor`. Each row names the form and version, the report's step and its label, the alert with its current step, forest class and places, who sent it and when, the decision, and `can_approve`. A caller without a role in the workspace gets 403.

### Approvals

A supervising officer on the alert (a division officer at division level or above, or a state administrator) posts `{"decision": "approved"}` or `{"decision": "returned", "note": "Recount the teams."}` to `/api/v1/workspaces/{slug}/submissions/{id}/approval`. A returned submission needs a note. Each submission has one decision, which never changes: repeating it returns the same answer, and a different decision gets 409. A field user gets 403. The decision records who, when and why.

### Referrals and preparedness

Open **Reports → Referrals and preparedness** to make a record and fill in
its first entry. An officer can choose a staff member whose permanent role
covers the record's unit. Otherwise the person creating it is the owner.
Each after-action record follows one corrective action and its owner.
A completion is itself a submission. It counts when an officer approves it.
If returned, the owner can submit a corrected entry. A prescribed burn takes
an authorisation entry and a separate completion entry.

Offence and relief referrals always link to an incident. A referral keeps
its own status after the incident is closed. Only staff with a permanent
role covering the referral's unit and a grant for its kind can see its
private entries or add follow-up entries. Review also requires a supervising
officer role. The latest approved entry supplies the summary visible to
other staff who can see the incident. Pending and returned summaries
remain private. Check the summary for names and reference IDs before
approving it. Use the reference fields for external case, evidence,
enquiry, beneficiary and payment IDs. Keep the source records in their
own systems.

These paths are relative to `/api/v1/workspaces/{slug}`.

| Request | Use |
|---|---|
| `GET /operations-records` | List accessible records. Use `incident` for one case or `cursor` for the next page. |
| `GET /operations-records/options` | Find scoped units with the optional `search` parameter. Give `unit` for its forms and available owners, or `record` for the latest published forms for that record. |
| `POST /operations-records` | Create a record with a client-generated UUID `id`, a `kind`, and a `unit` ID as a string. The `owner` is an optional user UUID. Referrals also require `incidentId` as a string. |
| `GET /operations-records/{record}` | Get the record and its newest entries, or just its approved summary and case link. Ask for older entries with `before` set to the last displayed submission UUID. |
| `POST /operations-records/{record}/submissions` | Submit `id`, `form`, `version` and `values`, with optional `deviceTime` and `completesRecord`. Read and review entries through the standard submission endpoints. |
| `PUT /operations-records/{record}/alerts/{alert}` | Link a burn with an approved authorisation to an alert under its unit. The officer can then record the alert's Controlled burn outcome through its workflow. |
| `PUT /operations-records/{record}/attachments/{attachment}` | Upload a file for a standalone record. Use the same file rules as an alert upload. The matching GET returns the uploader's receipt and the standard attachment endpoint serves the file. Referrals accept external references. |
| `PUT` or `DELETE /referral-grants` | A root administrator grants or revokes access with `kind` (`offence` or `relief`), `unit` (the unit ID as a string), and `user` (the staff UUID). Unit options provide IDs for this request. The grant covers descendants of the chosen unit within its hierarchy. |

Record kinds are `offence`, `relief`, `preparedness`, `training`,
`readiness`, `burn`, `after-action` and `patrol`. Standalone entries and
their attachments use an operations record as their scope. Field-report
exports, flat alert form views and situation reports use alert submissions.
Restricted reads, grant changes, approvals and alert links are audited.

Run `make demo-operations-records` on the fictional demo workspace. It adds
an offence referral on a closed case, an authorised burn linked to an
alert with the Controlled burn outcome, and an after-action finding with an
owner. The demo division officer has the offence grant.

### Damage assessment revisions

Save the first damage assessment at Final report. To revise it, submit a new
`damage-assessment` with its own ID and `provisionalSubmissionId` set to the
first assessment's ID. Both reports must be for the same alert. The original
has its own approval or return note and keeps its attachments. Multiple
revisions can link to the same original. The revision response includes
`provisionalAssessment` with the original ID, area, measurement method,
uncertainty and review decision. The alert's grants govern access to both
reports and their evidence.

### Source feedback

An alert can have feedback if its detection is from `fsi` and carries an
`externalAlertRef` in its source data. For the fictional demo, the source is
`demo_fsi`. Several alerts in one case can have different reference numbers
and findings. Each feedback record uses the approved flash update from that
alert. To include an area, use an approved damage assessment on the same
alert with an explicit attributable area and a reason. Feedback includes
only the area attributed to that alert. Staff can keep an unverified report
and prepare feedback once they know whether there was a fire.

`GET /api/v1/workspaces/{slug}/alerts/{id}/source-feedback` shows the external
reference and feedback records to staff who can see the alert. A supervising
officer can post `{"verificationId": "...", "assessmentId": "..."}` to the
same address. Omit `assessmentId` to send no area. The same pair of reports
finds the same feedback record and can be retried. The record keeps its
mapped choices, area, remarks, submission time and any decision and receipt
from the provider. Reports with different findings can produce a new
feedback record.

The [FSI FAST 3.0 feedback guide](https://fsi.nic.in/uploads/documents/technical_information_series_vol1_no2.pdf)
shows the public choice labels. The API maps form keys to those labels with
`source_feedback_choices.json`. Set `FIMRA_SOURCE_FEEDBACK_CHOICES` to an
absolute path to a JSON file with the same keys to supply provider codes.
**To confirm with FSI**

Confirm the current codes, required choices, alert reference and accepted
submission and receipt formats. Live FSI records stay
prepared until a sender is connected through the agreed exchange. The demo
sender creates a fictional acceptance without a network connection.

Run `make demo-response-forms` to load a fictional case with two source
alerts, distinct acceptance receipts and a returned provisional assessment
linked to an approved revision.

### Attachments

Upload each photo, signature or file before the submission, with an ID the phone makes:

```sh
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: image/jpeg" \
  --data-binary @site.jpg \
  "http://127.0.0.1:18090/api/v1/workspaces/demo/alerts/26/attachments/5ca1ab1e-0000-4000-8000-000000000001?name=site.jpg"
```

The API accepts JPEG, PNG and WebP images, PDF, ZIP, plain text and CSV, up to `FIMRA_ATTACHMENT_MAX_MB` (25 MB by default). Images, PDF and ZIP files must look like the type they claim. The first upload gets 201, a retry of the same file gets 200, and another file with the same ID gets 409. `GET /api/v1/workspaces/{slug}/attachments/{id}` downloads a file as an attachment, never shown inline.

After a dropped connection, the uploader can request `GET /api/v1/workspaces/{slug}/alerts/{id}/attachments/{attachment}`. It returns the stored file's name, type, size and SHA-256 hash. Only the original uploader can check the receipt while they still have access to the alert. The phone compares the receipt to its queued file before moving on. A report is accepted after all files it references are stored.

Attachments are never overwritten. Each file is stored once under its SHA-256 hash, and its record cannot change. Uploads and downloads need the same access to the alert as its detail view, and both are recorded in the audit log. Photos are stored exactly as taken, including any location in their EXIF data. [PLAN.md section 6](../../PLAN.md#6-permissions-security-and-compliance) requires that location data is removed from photos before any public release, so a public view of attachments must strip it first.

| Variable | Default |
|---|---|
| `FIMRA_ATTACHMENT_STORE` | `local`: files on the API server's disk. `s3` uses an S3-compatible object store. |
| `FIMRA_ATTACHMENT_DIR` | `.form-attachments` (at the repository root when using Make). Local files, and uploads while they are checked. Use a separate directory for each stack. |
| `FIMRA_ATTACHMENT_MAX_MB` | `25` |
| `FIMRA_S3_ENDPOINT`, `FIMRA_S3_REGION`, `FIMRA_S3_BUCKET`, `FIMRA_S3_PREFIX` | For `s3`: the store's address, region (default `us-east-1`), bucket and an optional key prefix. Objects are addressed by path. |
| `FIMRA_S3_ACCESS_KEY`, `FIMRA_S3_SECRET_KEY` | For `s3`: the store's keys. Keep them in `.env`. |

The project does not yet bundle an S3-compatible store; which one is an open question in [PLAN.md section 14](../../PLAN.md#14-facts-and-access-to-confirm). `make attachments-s3-test` checks the S3 path against a small S3-compatible server that runs for the test only.

### Offline field maps

`GET /api/v1/workspaces/{slug}/offline-reference` returns a GeoJSON feature collection of simplified unit outlines, forest areas and exclusions. It includes units under the caller's current grants and clips forest areas and exclusions to those grants. A caller needs a role in the workspace. The field app stores this collection with the alerts and forms it can open without a signal.

### Flat views

Publishing a version creates views in the `form_views` schema whose columns are the form's columns, so fields can be charted and exported like ordinary columns. `f{id}` has one row per submission, where `{id}` is the version's database ID. `f{id}_{group}` has one row per entry of each repeating group, with `_entry` (such as `2` or `2.1`) and `_parent_entry` for entries inside another group. The table `form_version_views` and the version's `views` field list the names.

Columns from the form use the field keys and suitable types: numbers, dates, times, times with zones, text arrays for multiple choice, UUIDs for attachments and geometries in WGS 84 for shapes, with `<key>_area_ha` and `<key>_length_km` worked out from the shape. Columns added by the server start with an underscore, which no field key can: `_submission_id`, `_alert_id`, `_incident_id`, `_workspace_id`, `_submitted_by`, `_step`, `_device_time`, `_received_at` and `_location`. The validator allows only small letters, digits and underscores in keys, and the API checks names again and quotes them before it writes the view, so a form cannot inject SQL. The views are not filtered by permissions: anything that shows their rows to a user must join `_alert_id` to the user's alert access, as the API does.

### Starter pack

The [starter pack](../../packages/starter-pack/README.md) is a ready set of forms for the default workflow. The forms are built into the API.

| Form | Workflow steps |
|---|---|
| Control-room dispatch | Team sent (the control room sends a team) and Reached site (the team arrives), as the form's two stages |
| First report | First report |
| Final report | Final report |
| Manual fire report | None: saving it makes an alert. See [manual fire reports](#manual-fire-reports). |
| Patrol log | None: a patrol is not tied to an alert |

A workspace administrator at the root of the hierarchy uses these requests:

- `GET /api/v1/workspaces/{slug}/starter-pack` lists the starter forms. Each has `form`, `title`, `version`, its `steps` in the pack, its `status` (`present` when the workspace has a form with that key, otherwise `missing`) and the steps it is `assigned` to now. `enabled` is true when every starter form is present.
- `POST /api/v1/workspaces/{slug}/starter-pack` turns the pack on, in one transaction. Each starter form that the workspace does not have yet is added, published and assigned to its steps, and gets the status `added`. A form the workspace already has with the same key is left exactly as it is, with its versions, drafts and assignments, whoever made it. A step that already has another form is left alone too, and listed in that form's `skipped` with the reason, so a department's choice for a step is never changed.

Turning the pack on again is safe: it adds only starter forms that are still missing. It never brings back a step assignment that a department removed. The wizard's starter forms step and the forms screens use the same requests. The request is audited as `starter_pack.enable`, and each publication and assignment has its own audit entry.

With the pack on, the default workflow asks for each report before an alert moves on: the dispatch stage before leaving Team sent, the arrival stage before leaving Reached site, and the first and final reports before leaving their steps. The arrival stage repeats the dispatch answers, which the phone fills in from the first stage. An officer can approve each submission before verifying the alert. Approval does not hold up the workflow.

### Manual fire reports

The manual fire report records a fire reported by another source: a phone call from the public, forest staff, another agency or another satellite service. Until the FSI and Bhuvan connectors exist (PLAN.md section 15), this is also how staff record a fire from those services.

Post the answers to `/api/v1/workspaces/{slug}/manual-fire-reports`, like a submission without an alert or step:

```json
{
  "id": "5ca1ab1e-0000-4000-8000-00000000e001",
  "version": 1,
  "values": {
    "report_source": "public-call",
    "reporter_phone": "9000000000",
    "reported_at": "2026-03-15T14:30:00+05:30",
    "fire_location": {"type": "Point", "coordinates": [86.2975, 16.4187]},
    "visible_signs": "smoke"
  },
  "deviceTime": "2026-03-15T14:32:00+05:30",
  "location": {"longitude": 86.2975, "latitude": 16.4187}
}
```

Anyone with a role in the workspace can send one. The server checks the answers against the published `manual-fire-report` version, then makes a detection with the source `manual` at `fire_location`, observed at `reported_at`. The detection is matched in this workspace only, with the same forest classes, units and routing as a satellite detection, and its alert gets a workflow at New, joins or starts an incident, and notifies the responsible officers in the same transaction. The report is kept as a submission at the alert's New step. The answer is that submission, with the new alert in `alertId` and its address in the `Location` header.

The `id` makes a retry safe, as for submissions: the same request returns the first answer with 200, and another request with that ID gets 409. Nothing is saved, and the answer is 422 with a plain reason, when:

- the place is outside the workspace, outside the forest and its edge, or on the list of known heat sources, so a satellite detection there would make no alert either;
- the new alert would be outside the units the caller can see, so the caller could not follow it;
- the answers do not fit the form, or that version is not published.

A department can change the form, but it must keep a date and time called `reported_at` and a point called `fire_location`, outside any repeating group, and have no stages. The form takes no photos or files, because attachments are uploaded for an alert and this report is what makes the alert. Photos from the site go in the dispatch and first reports.

Manual detections appear in the detection tiles, counts and exports with the source `manual`. They have no ingest run, so feed health ignores them. A re-match after publishing a layer keeps each one to the workspace it was recorded in.

## State-approved aggregate extracts

A root workspace administrator can preview and sign an exchange window under
**Reports → State return**. See the [version 1 exchange guide](../../packages/state-extract/README.md)
for the schema, coverage and counting rules, examples, and key rotation.

Use the following endpoints on `/api/v1/workspaces/{slug}/state-extracts`.

| Request | Result |
| --- | --- |
| GET | Producing authority, signed revisions, current flags and validation receipts. |
| POST with `action: "preview"`, `from` and `to` | Validates the proposed documents and returns a digest for approval. Dates are inclusive closing dates from a single season. |
| POST with `action: "approve"`, the same dates and the preview `digest` | Signs and saves the incident and companion files and their receipts. A changed preview or overlapping window returns 409. Reuse the exact window to issue a correction. |
| POST `/settings` with `action: "configure"`, `stateCode` and `unitCodeSystem` | Sets the authority's fixed codes and generates its signing key. Encrypted workspace settings must be enabled. |
| POST `/settings` with `action: "rotate"` | Generates a new signing key and keeps all public keys for verification. |
| GET `/{id}/incident` or `/{id}/preparedness` | Downloads the selected signed JSON file. |
| GET `/keys/{keyId}` | Returns the state code, key ID and base64 Ed25519 public key. |
| POST `/validate` with the signed JSON | Checks the schema, coverage and signature against a trusted workspace key and issues a receipt. |

Approval, validation, download and key creation are audited. Files, receipts
and links to older revisions are kept in the export history. Existing form
versions stay available. In a workspace using an older starter form, publish
an updated form version with the optional state allocation or preparedness
quantity fields from the starter pack. Assign it to the applicable step or
use it for the operations record.

## National portal

A national workspace receives signed state extracts. Keep its role assignments
separate from the producing workspaces. A national role assignment covers one
state in the receiving hierarchy. The state chooses which windows and records
to share inside that scope.

### Set up the receiving workspace

1. Create a `workspaces` row with `kind = 'national'`. Give it an exchange
   hierarchy with a national root and one child unit for each participating state.
2. Add each state to `national_states` with its hierarchy and child unit path,
   its agreed state and unit-system codes, and the highest location precision
   it allows. Zero decimal places means a whole-degree grid. One means a
   tenth-degree grid. The public view uses the state name only.
3. Obtain the producer's Ed25519 public key through the agreed trust channel.
   Register its fingerprint and raw 32-byte public key in
   `national_state_keys` for that state. Register new keys independently when
   a state rotates its key. Remove trust for revoked keys.
4. Assign roles through `role_assignments` at the corresponding state child
   unit. Use the signed-in identity's OpenID Connect subject in `users`.
   A role at the national root grants no access to these records.

| Role | View |
| --- | --- |
| `national_ministry` | State totals and preparedness or grant figures shared for each reporting window. |
| `national_survey` | State and national satellite detection measures, and aggregate FSI feedback statuses that the state has shared. |
| `national_disaster` | Major incidents and assistance updates explicitly shared by the state. |
| `national_nodal` | Own state's submissions and receipts, sharing controls, publication and incident updates. |
| `national_public` | The approved state-level releases in the assigned scope. |

Use a sharing agreement to decide who can receive each record, set precision,
and agree on retention and how to identify shared events. Use references and
approved summaries in major incident updates. Keep personal and case evidence
in the producing workspace.

### Exchange and views

These requests use a bearer token and start at
`/api/v1/workspaces/{slug}/national`. The portal in the web app opens the
view for the signed-in user's role.

| Request | Result |
| --- | --- |
| `GET /` | The caller's national roles and the states they can submit for. |
| `POST /upload` or `POST /push` | Receive the signed JSON body from a nodal officer or a state client with the nodal role. Return a receipt on success. |
| `GET /ministry`, `/survey`, `/submissions`, `/public` | Return rows for the caller's role, state scope and shared records. |
| `PUT /states/{state}/sharing` | Set `ministry`, `preparedness`, `survey` and `feedback` for a window using its inclusive closing dates `from` and `to`. Opening a window records an expected return even before an extract arrives. |
| `PUT /states/{state}/publication` | Approve the current incident extract for `from` and `to` using `extractId`. Set `extractId` to null to withdraw the release. |
| `PUT /states/{state}/satellite` | A survey officer records satellite measures for a shared comparison window. Include `from`, `to`, `source`, `product`, `startsAt`, `endsAt`, `expected`, `reported` and `detections`. The coverage counts are expected and reported satellite passes. Use null for detections when no coverage was reported. |
| `PUT /states/{state}/feedback` | The nodal officer supplies the state-approved FSI feedback counts for `from` and `to`, using `prepared`, `submitted`, `accepted` and `rejected`. |
| `GET /incidents` | Read the latest visible updates and the count of distinct shared event IDs. |
| `PUT /states/{state}/incidents/{incident}` | Record a nodal officer's update. Send `sharedEventId`, `fsiId` if known, `status`, `severity`, `occurredAt`, `nextUpdateAt`, `threats`, `aidRequested`, `aidAccepted` and `provisionalImpacts`. Coordinates are optional and get rounded to the agreed precision or a coarser `precisionDecimals`. Set `shared` to permit disaster officers in scope to read this record. |

A root state administrator on the same installation can also push a saved
signed file with `POST /api/v1/workspaces/{source}/state-extracts/{id}/{kind}/push`.
Send `{"destination":"receiving-workspace-slug"}`. The receiver checks its
registered key for local and remote submissions. An exact replay returns the
same receipt. A correction replaces only its own state, window and kind.
The two document kinds keep separate revision chains and must agree on the
approval and dates when both are supplied. Older receipts remain in submissions.

The survey view names each source and shows its own expected, reported and
missing coverage. The state coverage counts unit-days. Check both periods
before comparing the figures. The restricted channel uses the same
`sharedEventId` across participating states and keeps each state's own update
and aid request. It counts that event once across the visible states.
State totals are reported separately because the signed totals carry no
incident identifiers. The audit log records authenticated channel requests,
the records returned, accepted updates and refused writes.

Public releases show the approved state geography and the new confirmed fire
count when it is at least five. The public view uses only the approved current
revision. A correction removes the earlier public figures until the state
approves the replacement.

### Try the fictional portal

Run `make demo-national-portal` on the migrated development database. The
replay loads a signed correction, a missing expected return and a shared event
reported by two fictional states. Use `national.ministry`, `national.survey`,
`national.disaster`, `state.nodal`, `north.nodal` or `public.viewer` with the
development realm's demo password. These accounts are available when the realm
is imported from the updated file. The integration test uses a test issuer to
exercise the same subjects without editing a running realm.

Run `make national-test-integration` to test receiving, corrections,
permissions, public release and the audit log.

## File exports

Any user with a role in a workspace can export what they can see on the map or in the alert queue. The geo worker writes the file. Run it with `make geo-worker-up`.

- `POST /api/v1/workspaces/{slug}/exports` takes a JSON body and returns HTTP 202 with the export's status and a `Location` header.
- `GET /api/v1/workspaces/{slug}/exports/{id}` returns the status: `pending`, `ready`, `failed` or `expired`, with the row count, file size and file name.
- `GET /api/v1/workspaces/{slug}/exports/{id}/file` downloads a ready file.

| Field | Meaning |
|---|---|
| `kind` | `alerts` (the alert queue), `detections` (the matched detections on the map) or `submissions` (field reports). Required. |
| `format` | `gpkg` (GeoPackage, recommended), `shapefile` (zipped), `kml` (KMZ), `geojson`, `flatgeobuf`, `csv_wkt` (the point as well-known text), `csv_lonlat` (longitude and latitude columns) or `xlsx` (Excel). Required. |
| `hours` | The time window, from 1 to 720 hours. The default is 168. |
| `forestClasses` | A list of `inside`, `near_edge`, `outside` and `fixed_heat_source`. Detections default to the map's classes, without `outside`. Alerts default to all four. |
| `unitPath` | Only rows under this unit path, as on the alert queue. |
| `queue`, `step` | Alerts and submissions only: one queue (`unit`, `edge_review` or `triage`) and the alert's current workflow step, such as `new`. |
| `form`, `decision` | Submissions only: one form, such as `first-report`, and `pending`, `approved` or `returned`. With a form, the file has a column for each of its answers. |

A user without a role in the workspace gets HTTP 403. An export of more than 100,000 rows gets HTTP 422 and should use narrower filters. Only the requester can read an export's status or download its file. Another user gets HTTP 404, and the requester also needs a role in the workspace at the time. A file is kept until its expiry time, which is set when the export is requested. After that the download returns HTTP 410. The API removes expired files and their saved rows every ten minutes.

### How the rows are chosen

The request saves the exact rows the user may see in `export_rows`, in one SQL statement inside the request's transaction ([exports.sql](exports.sql)). It uses the same rule as the endpoints the user already sees:

- **Detections** follow [tiles.sql](tiles.sql): `match_under_grant()` on the match's paths.
- **Alerts** follow [alerts.sql](alerts.sql): `match_under_grant()` on the alert's own routing snapshot, and review queues only for grants at division level or above.
- **Submissions** follow the same rule through their alert, as in [submissions.sql](submissions.sql). Their time window is when the report arrived.

The worker never sees the user, the grants or the filters. It is given only an export ID, and it reads rows by joining `export_rows` to detections, matches and alerts by their keys. It cannot widen the set:

- The database accepts new export rows only from the transaction that created the export, only while it is pending, only in its workspace and only up to its saved row count.
- Export rows cannot be changed. The request itself, with its filters, roles and row count, cannot be changed either.
- A finished file can never record more features than the saved row count. Rows can only drop out, when their detection or alert is deleted, and the file's note says so.

The request freezes each row's observation-time boundaries and the alert's
original dispatch. The export worker reads those saved values. Workflow
steps are read when the file is written.

### Contents

Each file has point geometry in WGS 84 (EPSG:4326) and one row per detection or alert, newest first. The fields are the detection ID, observation time in UTC, source, product, satellite, forest class and triage reason. Then come the code and name of every level of the main territorial hierarchy (`state_code`, `division_name` and so on), the forest feature code, fire radiative power, confidence, longitude and latitude. The `boundary_version_ids` field lists the versions in force at observation
time. If a list exceeds the Shapefile field width, read it in
`boundary_versions.json` in the archive. Alert exports add the alert ID,
original dispatch queue and unit path, rule name, lead and supporting unit
names at request time, creation time, current workflow step with its label
and time, and incident ID. Long supporting unit lists are stored in
`supporting_units.json` in Shapefile archives.

Submission exports have one row per report. The point is the detection of the report's alert. The fields start with the report ID, form, version and title, the step it was filled in at, when the server received it and when the device saved it, the decision and its time, and where the report was sent from. The alert's fields follow. With a `form` filter, every answer outside a repeating group follows as a column from the version's flat view: shapes as well-known text, lists joined by commas, and the area and length the server worked out. A column whose name clashes with another field starts with `answer_`. Repeating groups stay in the flat views. The file never names who sent or decided a report, but free-text answers are as staff typed them, and the note says so.

Every export carries a note of its source, filters, time window, coordinate system, request and generation times, row count and the requesting role. It never names the people involved. GeoPackage and Excel files hold it in the `export_note` and `export_fields` tables. Every other format is a zip file with the note in `README.txt` beside the data. Shapefile field names are limited to 10 characters. The note lists each field's short name, such as `divisio_cd` for `division_code`. Each export, and each download, is recorded in the audit log with its filters and row count.

Run `make export-test-integration` with the stack, Keycloak and geo worker running. It exports as each demo user and checks that the rows match what the same user sees in the alert queue and in detection tiles. It checks that `no.role` is refused, that one user cannot read another's export, that expiry removes the file and that the audit rows exist. It then opens every downloaded format with OGR in the geo worker container and prints its layers, geometry, coordinate system, fields and feature count.

Run `make submission-export-test-integration` with the stack and Keycloak running. Reports can never be deleted, so it makes its own database, `fimra_submission_export_test`, and runs a geo worker against it. A beat guard and the state administrator file first reports on two synthetic alerts, one in the division officer's division and one outside it. The officer lists and approves the first, cannot see or decide the second, and every export of field reports holds only what each user may see, in every format.

## GIS link

Desktop GIS such as QGIS and ArcGIS Pro can read a workspace live, without
downloading a file. The core API serves a read-only
[OGC API – Features](https://ogcapi.ogc.org/features/) service for each
workspace at `/ogc/workspaces/{slug}`. It implements Part 1, Core, with GeoJSON
responses and the OpenAPI 3.0 definition. Coordinates are WGS 84 longitude and
latitude (CRS84), the only coordinate system offered.

### What each person sees

Every answer contains only what the person sees in the web app. The rules are
the same SQL as the endpoints the web app uses:

| Collection | ID | Rule |
|---|---|---|
| Detections | `detections` | As [detection tiles](#detection-tiles): `match_under_grant()` on the match's paths. A root grant covers every match, including matches with no unit. All four forest classes are included. |
| Alerts | `alerts` | As the [alert queue](#alert-queues): `alert_path_visible()` on the alert's own routing snapshot, so the review and triage queues need a grant at division level or above. |
| Published forest and known heat sources | `layer-{layer slug}`, such as `layer-forest` | As the [reference map](#workspace-map): every member of the workspace sees the published version. |
| Current hierarchy units | `units-{hierarchy}-{level}`, such as `units-territorial-beat` | As the reference map. One collection for each level of each hierarchy. |

A person without a role in the workspace gets HTTP 403 for every page,
including the landing page. A hidden or missing feature returns 404.

Detections have the detection ID, observation time in UTC, source, product,
satellite, forest class, triage reason, forest feature code, fire radiative
power and confidence. Then come `place_hierarchy`, the code and name of every
level of the main territorial hierarchy (`state_code`, `beat_name` and so on,
as in file exports) and `places`, the JSON text that detection tiles carry.
Alerts add the alert ID, queue, current workflow step with its label and time,
`overdue` and creation time, and keep the class, reason and units they were
routed with. Layers have the feature code and name, and forest adds
`legal_status`. Units have the code, name, path, hierarchy and level.

### Requests

| Path | Returns |
|---|---|
| `/ogc/workspaces/{slug}` | The landing page with links to the rest |
| `/ogc/workspaces/{slug}/conformance` | The conformance classes: core, GeoJSON and OpenAPI 3.0 |
| `/ogc/workspaces/{slug}/api` | The OpenAPI 3.0 definition, which tells clients the page size limits |
| `/ogc/workspaces/{slug}/collections` and `/collections/{id}` | The collections the workspace offers, with the workspace boundary as their extent |
| `/ogc/workspaces/{slug}/collections/{id}/items` | One page of features as a GeoJSON feature collection |
| `/ogc/workspaces/{slug}/collections/{id}/items/{featureId}` | One feature |

The items request accepts:

| Parameter | Meaning |
|---|---|
| `limit` | Features on one page, 100 by default. Values above 1,000 are reduced to 1,000. |
| `bbox` | `west,south,east,north` in degrees. Six numbers are accepted and the heights are ignored. |
| `datetime` | Detections and alerts only, on observation time: one RFC 3339 time, or an interval such as `2026-03-01T00:00:00Z/..` or `../2026-03-31T23:59:59Z`. Layers and units ignore it. |
| `forest_class` | Detections and alerts only: classes separated by commas, such as `inside,near_edge` |
| `queue`, `step` | Alerts only: one queue (`unit`, `edge_review` or `triage`) and one current workflow step, such as `new` |
| `cursor` | Set by the `next` link. Follow the link rather than building it. |

Detections and alerts are newest first, and layers and units are in ID order.
When there are more features, the page has a `next` link. Each page continues
after the last row of the previous one, by observation time and ID, on the
existing indexes of matches and alerts by workspace and observation time. No
rows are skipped with an offset, so later pages cost no more than the first.
Pages do not report a total count. Unknown
parameters, a coordinate system other than CRS84 and a malformed `bbox` or
`datetime` return HTTP 400. Links use the request's host. Behind a proxy, keep
the `Host` header and set `X-Forwarded-Proto: https`.

Incidents will be one more collection when they are built.

### Personal access keys

Desktop GIS cannot easily use the browser sign-in, so each person can make
personal access keys in the web app (**Settings → GIS link**),
or with these endpoints and a signed-in bearer token:

- `GET /api/v1/access-keys` lists the caller's unrevoked keys with `id`,
  `name`, `hint` (the first six characters after `fimra_`), `createdAt`,
  `expiresAt`, `lastUsedAt` and `expired`.
- `POST /api/v1/access-keys` takes `{"name": "Office laptop", "expiresInDays": 90}`
  and returns HTTP 201 with the key in `key`. This is the only time the key is
  shown. Leave out `expiresInDays` (1 to 730) for a key that does not expire.
  A person can hold 20 unexpired keys.
- `DELETE /api/v1/access-keys/{id}` revokes one of the caller's own keys at
  once. Another person's key returns 404.

Serve the API over HTTPS outside development, because HTTP Basic sends the key
with every request. The database stores only a SHA-256 hash of each key. A key acts with exactly
its owner's grants at the time of each request, so removing a role takes effect
at once. Revoke the keys of anyone who leaves.

A key is accepted **only on the `/ogc/` routes**, in either of these ways:

- **HTTP Basic**, with any user name and the key as the password. This is what
  QGIS and most GIS software offer.
- The **`X-API-Key` header**, for scripts and for QGIS's API header method.

Every other route refuses a key with HTTP 401, including the key endpoints
themselves. A missing, malformed, revoked or expired key gets HTTP 401 with a
Basic challenge. A signed-in bearer token also works on the `/ogc/` routes.

The audit log records `access_key.create` and `access_key.revoke` with the
person's subject, and `access_key.use` with the key as the actor (`api_key`),
the owner's subject, the workspace and the path. Use is recorded with the
key's last-used time at most once a minute for each key, so the log shows when
and from where a key was used without a row for every map pan.

### Connecting QGIS

1. In the web app, open the account menu and choose **GIS link keys**. Make a
   key and copy it. Copy the service address shown on the same page, for
   example `http://127.0.0.1:18090/ogc/workspaces/demo`.
2. In QGIS 3, choose **Layer › Add Layer › Add WFS / OGC API – Features Layer**,
   then **New**.
3. Give the connection a name and paste the address as the URL. Set
   **Version** to **OGC API – Features** if QGIS asks.
4. Under **Authentication**, add a configuration with the **Basic** method.
   Enter any user name and paste the key as the password. QGIS keeps it in its
   encrypted password store.
5. Choose **OK**, then **Connect**. Pick `detections`, `alerts` or a layer and
   choose **Add**.

To read the service from the command line with GDAL's OAPIF driver:

```sh
ogrinfo -ro -so -al --config GDAL_HTTP_AUTH BASIC \
  --config GDAL_HTTP_USERPWD "gis:$KEY" \
  OAPIF:http://127.0.0.1:18090/ogc/workspaces/demo
```

`make api-test-integration` makes a key for each demo user and compares every
collection with the detection tiles, the alert queue and the reference data
for that user. It checks single features, bounding boxes, paging, refused,
revoked and expired keys and the audit rows. It then runs `ogrinfo` in the
geo worker's GDAL base image on the host network. ogrinfo reads every
collection, the state administrator with HTTP Basic and the division officer
with the `X-API-Key` header, and the test compares each count with the API.

## Notifications

The alert's saved paths decide who can receive a notification. Current grants
are checked again before email delivery and when someone opens their inbox.
Each workspace starts with these rules for both in-app notifications and email,
and pushes new unit alerts to the field staff's phones.

| Event | Recipients |
| --- | --- |
| New unit alert | Field staff and division officers whose grants cover the alert; field staff also by push |
| New edge review or triage alert | People whose grants let them review that alert |
| Alert overdue at its current step | Division officers whose grants let them see the alert |
| Feed-health alert opens | People with a role at the root of a workspace hierarchy |

The alert or feed-health insert records its notifications in the same database
transaction. For a new alert this happens after it joins its incident. A
recipient gets one new-alert notification per incident and channel: the first
member alert they can see notifies them, and later members that they can also
see do not. A member they could not see before, such as one in another unit,
still notifies them. Merged incidents count as one. A background check records an overdue event once for each step
entry, including when an alert returns to a step it has visited before. Each
event, recipient and channel has one database row, even when multiple grants
or rules match. Replaying a feed or re-matching an existing alert leaves that
row alone. A re-match that opens a new alert can notify its officers.

### Endpoints

All endpoints require a bearer token.

- `GET /api/v1/notifications` returns `items`, `unreadCount` and `hasMore`.
  The result starts with unread items and includes up to 50 per page. Use
  `offset=50` for the next page. Alert items include `forestClass`, `beatName`
  and `divisionName` from their routing snapshot, and the alert's
  `incidentId`. Missing values are null.
  Use `view=all` or `view=unread` for newest-first results. For those views,
  pass the last item's ID as `before` to load older items. The unread count
  covers the entire inbox in every view.
- `POST /api/v1/notifications/{id}/read` marks one of the caller's
  notifications read and returns `204`. It is safe to repeat.
- `POST /api/v1/notifications/read-all` marks all of the caller's visible
  in-app notifications read and returns `204`. It is safe to repeat.
- Use `GET /api/v1/notifications/preferences` to read preferences. Use
  `POST` with `{"emailMuted":true}` or `{"emailMuted":false}` to set them.
  In-app notifications stay on when users mute email.
- `GET /api/v1/workspaces/{slug}/notification-rules` lists the rules. A state
  admin at the workspace root can replace them with a `POST` containing an
  array, for example
  `[{"event":"alert_new","recipients":"reviewers","channel":"in_app","queue":"triage"}]`.
  Events are `alert_new`, `alert_overdue` and `feed_open`. Select recipients
  with `field_staff`, `division_officer`, `reviewers` or `root`. Channels are
  `in_app`, `email` and `push`. Feed-health rules cannot use `push`. An alert rule can filter by `queue` or `forestClass`.
  Forest classes supported here are `inside` and `near_edge`. Feed-health rules
  use `root` without a filter. Changes apply to new events.

### Email delivery

Email is disabled unless `FIMRA_SMTP_ADDR` is set. The web app requests the
OpenID Connect `email` scope. With email enabled, the API saves a verified
address from the token on the user row when `/me` loads. Provision this claim
and `email_verified` in your sign-in provider. A later `/me` request without a
verified address clears the stored address. The address is personal data.
Inbox and preferences responses omit it. The audit log records address
changes and access for delivery without recording the address.

| Setting | Value |
| --- | --- |
| `FIMRA_SMTP_ADDR` | Mail server host and port |
| `FIMRA_SMTP_FROM` | Sender email address |
| `FIMRA_SMTP_SECURITY` | `starttls` by default, `tls` for implicit TLS, or `local` for an unauthenticated loopback mail catcher |
| `FIMRA_SMTP_USERNAME`, `FIMRA_SMTP_PASSWORD` | Optional mail server credentials, supplied together |
| `FIMRA_WEB_URL` | Full URL of the web app for links in email |

A River job checks the database outbox. Confirmed temporary failures retry
with increasing delays and a maximum of five attempts. Permanent failures end
the delivery. SMTP may accept a message and lose the connection before
confirming it. The job records that outcome, or a worker crash during a send,
as `uncertain` and leaves it for operator review. Messages are plain text and
contain a link without detection coordinates. An email is queued only when
the recipient has a verified address on file and has left email on.

The delivery interface includes a disabled stub for text messages. A text
message deployment needs the agency's gateway and templates registered under
India's DLT rules.

## Field phones and push

The field app registers each sign-in on a phone as a device. New alerts reach
the phone as push notifications, and an administrator can ask a lost phone to
delete its field data.

### Why UnifiedPush and ntfy

Push goes through [UnifiedPush](https://unifiedpush.org), an open standard
for push on Android that does not need Google's services. The user installs a
push app (a "distributor"), such as ntfy, and connects it to a push server
the agency runs itself. The field app gets an address on that server, and the
API sends each message to it as Web Push ([RFC 8030](https://www.rfc-editor.org/rfc/rfc8030)),
encrypted for the phone ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)),
so the push server cannot read it.

The development stack runs [ntfy](https://ntfy.sh) as the push server. It is
small, self-hosted, and widely used as a UnifiedPush server and app. Its
licence (Apache 2.0, or GPLv2) and the UnifiedPush connector's (Apache 2.0)
can be combined with the AGPL. Google's Firebase Cloud Messaging is optional
and off by default. The field app built from this repository uses UnifiedPush
only.

Push messages carry no detail about a fire. A message holds the notification,
alert and workspace IDs and a generic title such as "New fire alert". The app
fetches the alert over the signed-in API, which applies the user's grants.

### Settings

| Setting | Value |
| --- | --- |
| `FIMRA_PUSH_SERVERS` | Comma-separated origins of the push servers phones may use, such as `https://push.example.org`. Plain HTTP is allowed only on a loopback address, for development. Empty turns UnifiedPush off. |
| `FIMRA_PUSH_FCM_CREDENTIALS_FILE` | Optional path to a Firebase service account key file. Empty turns Firebase Cloud Messaging off. |

The API only sends to endpoints on the listed servers and never follows a
redirect, so a registration cannot make it call other addresses. A phone
whose push app uses another server is registered without push, and the app
shows the reason.

### Delivery

The `push` channel follows the same rules as the other channels: one
notification per event or incident and recipient. When the notification is
recorded, it gets one message for each of the recipient's phones that can
receive push then. A phone registered later, a replayed feed or a re-match
never sends it again. The notification job sends due messages every 15
seconds. Temporary failures (HTTP 429 or 5xx, or no connection) retry with
increasing delays, up to five attempts. A 404 or 410 means the phone's push
app dropped the address, so the API stops using it until the app registers a
new one. A message a stopped worker left half-sent is sent again; the app
shows each notification once by its ID, so a repeat replaces the first.

A message is skipped when the phone has signed out, been removed or wiped, or
the recipient can no longer see the alert.

### Device endpoints

All of these need a bearer token. The field app also sends its device ID in
the `Fimra-Device` header on every call.

- `PUT /api/v1/devices/{id}` registers the caller's phone, or records its
  latest contact and push address. The ID is a UUID the app makes at sign-in.
  Send `platform` (`android`, `ios` or `web`), `appVersion` and `push`, which
  is null or `{"provider":"unifiedpush","endpoint":"…","publicKey":"…","auth":"…"}`
  with the phone's Web Push keys in unpadded base64url, or
  `{"provider":"fcm","endpoint":"<token>"}`. The answer has the `device`,
  the `pushProviders` the server uses and, when push cannot be used, a
  plain-English `pushProblem`. An ID that belongs to another user is not
  found. A user has at most ten active phones; registering another removes
  the one unused for longest.
- `GET /api/v1/devices` lists the caller's phones, newest contact first, with
  `current` set on the calling phone.
- `DELETE /api/v1/devices/{id}` removes one of the caller's phones. The field
  app adds `?reason=sign_out` when it signs out. A removed phone gets no more
  pushes and is told to sign in again at its next call.
- `POST /api/v1/devices/{id}/wipe` lets owners wipe their own phone.
- `GET /api/v1/workspaces/{slug}/devices` lists the phones of people with a
  role at or below the caller's units, with each owner's name. It needs a
  state administrator role, or a division officer role at division level or
  above. A state administrator at the root sees the whole workspace.
- `POST /api/v1/workspaces/{slug}/devices/{id}/wipe` sets the wipe flag on a
  phone the caller manages. It cannot be undone. The API also sends the phone
  a push message asking it to call in.
- `POST /api/v1/devices/{id}/wiped` is the phone's report that it deleted its
  data. It is the only call a wiped phone may still make.

Each device shows `status` as `active`, `signed_out`, `removed`,
`wipe_pending` or `wiped`, with `push` true when it can receive alerts now.

### Remote wipe

A wiped phone is refused on its next signed-in call, whichever endpoint it
calls, including registration. The API recognises it by the `Fimra-Device`
header or by the sign-in session in the token (the `sid` claim), so a call
without the header is caught too. The answer is HTTP 401 with
`{"code":"device_wiped","error":"…"}`; the field app then deletes its data and
returns to sign-in (see the [field app guide](../../apps/mobile/README.md#remote-wipe)).
A removed phone gets `"code":"device_revoked"`. Other sessions of the same
user carry on.

The audit log records `device.register`, `device.revoke`,
`device.wipe_request` (with the workspace), `device.wipe_signal` the first
time the phone is told, and `device.wipe_confirm` when it reports back.

### Trying push locally

`make push-up` starts ntfy on `127.0.0.1:18110` (`FIMRA_NTFY_PORT`). Set
`FIMRA_PUSH_SERVERS=http://127.0.0.1:18110` and run the API. To watch
messages without a phone, register a device with an endpoint such as
`http://127.0.0.1:18110/upMyTest?up=1` and read
`http://127.0.0.1:18110/upMyTest/json?poll=1`. The message body is encrypted
for the phone's key. `make api-test-integration` starts ntfy and checks
registration, delivery through ntfy and a fake second server, a replayed
feed, removal and wipe with synthetic phones.

## First-run setup

A fresh install has no workspaces. The wizard in the web app takes the first administrator from there to a working alert map (PLAN.md section 7).

### Claiming the install

The first signed-in user who sends the one-time setup code becomes the state administrator at the root of the new workspace. The code guards the install, so a visitor who reaches the sign-in page first cannot claim it.

- Without `FIMRA_SETUP_CODE`, the API makes a random code at start-up, about 79 bits in four groups such as `ABCD-EFGH-JKMN-PQRS`, and prints it once in its log as `setupCode`. Only someone who can read the server's log can use it. A restart prints a new code.
- With `FIMRA_SETUP_CODE`, of at least 12 letters and digits, the API uses that code and does not print it. This suits automated installs.
- Codes compare in constant time and ignore case, spaces and dashes. After 10 wrong codes in 15 minutes, every attempt is refused until the window passes.
- The claim works exactly once. It runs in one transaction under an advisory lock and adds the only row `install_setup` can hold. Once any workspace exists, every claim gets HTTP 409, even with the right code.
- The claim is audited as `setup.bootstrap`, with the administrator's subject.

The claim creates the workspace, a `territorial` hierarchy with a `state` level, and a root unit with the chosen state code but no shape yet. A state chosen from the Fire Map's list also brings its districts (see [Units from a list](#units-from-a-list)), so cases start at once. The administrator's grant is on that root unit. Publishing the state boundary later replaces the unit at the same path, so the grant stays valid. A state file with a different code is blocked from publishing.

### Wizard endpoints

All except the first two need a state administrator grant at the workspace root.

- `GET /api/v1/setup` returns `bootstrapAvailable`.
- `POST /api/v1/setup/bootstrap` takes `setupCode`, `mode`, `workspaceName`, `workspaceSlug` and `stateCode`. Only `state` mode is available in phase 1; `national` gets HTTP 400 with that reason.
- `GET /api/v1/workspaces/{slug}/setup` returns the wizard state: mode, preset, levels with labels, the layer checklist, each step's status, the FIRMS key status, whether email is on, the finish time and the hierarchy presets. A workspace made before the wizard gets a setup record on first use.
- `POST .../setup/hierarchy` takes a `preset` and the full list of `levels`, each with a `slug` and `labels` such as `{"en": "Beat", "hi": "बीट"}`. Levels that already have units keep their identifier; only their labels can change.
- `POST .../setup/steps/{step}` marks `units`, `people` or `forms` as `done` or `skipped`. Units can be done once one unit is below the state; skipping keeps the whole state as one unit. Starter forms can be done only once every starter form is in the workspace: turn them on with the [starter pack](#starter-pack) first. Map files, the NASA key, email and the GIS link are optional and set later in Settings.
- `POST .../setup/finish` closes the wizard once every step is done or skipped. `POST .../setup/reopen` opens it again.
- `GET .../setup/units` lists current units for the invitation form.

`GET /api/v1/me` also returns `setup`: `bootstrapAvailable`, the `unfinished` workspaces whose wizard the caller should see, and `claimedInvitations`.

Layers use the [layer import endpoints](#layer-imports). The wizard names its layers after the levels, such as `territorial-beat`. Publishing the top level of the wizard's hierarchy sets the workspace
boundary to the published state shape. Choose a preset with a sub-division
or section to use that level on some branches. Edit the level labels in
the wizard. A row in the range or beat upload can name its actual parent
code when its branch skips an optional level.

### Encrypted settings

The FIRMS key is stored in `installation_settings_secrets`, sealed with AES-256-GCM. Other workspace secrets use `workspace_settings_secrets`. The encryption key comes from `FIMRA_SETTINGS_KEY` and stays in the API process. Each value has its own random nonce and is bound to its sealing context and setting name. Each row records the ID of the key that sealed it.

- `GET`, `PUT` and `DELETE /api/v1/workspaces/{slug}/settings/firms` read, save and remove the FIRMS map key. `PUT` takes `{"mapKey": "..."}`. Every answer gives only `set`, `setAt`, the last four characters as `hint`, the `source` (`settings`, `environment` or `none`) and whether encryption is on. The key itself is never returned.
- `POST .../settings/firms/test` asks FIRMS for the data availability of `VIIRS_NOAA20_NRT` with the key the poller would use. The test distinguishes a rejected request from a successful response whose latest date is older than yesterday in UTC. It redacts the key.
- Authorized workspace settings administrators manage the same installation key. Saving, removing and testing are audited against the workspace that made the request without recording the value. The key is never logged: FIRMS errors pass through the client that removes it from URLs.

To rotate the settings key, set the new key in `FIMRA_SETTINGS_KEY` and list the old one in `FIMRA_SETTINGS_OLD_KEYS`. Restart the API, which can then open both. Run `make rotate-settings-key` to seal every saved secret with the new key, then remove the old key.

### Invitations

An invitation is a pending grant keyed by email address, for people whose accounts live in the agency's own identity provider. To add people without email, see [People](#people).

- `GET`, `POST` and `DELETE /api/v1/workspaces/{slug}/invitations[/{id}]` list, create and revoke invitations. `POST` takes `email`, `role` (any role in [People](#people)) and `unitPath`. The list shows addresses masked, such as `d…@example.invalid`.
- Invitations expire after 14 days.
- On each `GET /api/v1/me`, a token with a **verified** email claim matching an invitation turns it into a role grant. Unverified addresses claim nothing.
- An invited address is personal data. The invitation is deleted when it is claimed or expires; an hourly job and each list request remove expired ones. Audit entries name the invitation, role and unit, never the address. The address is not logged and not stored in the job queue.
- With email on, a River job sends one invitation email. It reads the address from the invitation when it sends, so a revoked or claimed invitation sends nothing.

`make wizard-test-integration` checks all of this on a fresh database with only migrations applied. It claims the install, picks a preset, adds units from a list and invites an officer to one, uploads the demo source files through the import and publish endpoints and checks that they keep the listed units, saves a FIRMS key, invites the demo officers, polls a fake FIRMS server and checks what each officer's alert queue shows. It also checks that a second claim fails, that expired and unverified invitations grant nothing, and that no key or address reaches the logs, API answers, audit log or job queue.


### People

The state administrator at the workspace root adds people with a name, a user ID, a role, a unit and an optional phone number. No email is needed. The API makes the account in Keycloak through the admin REST API and the role here, so it works at the first sign-in.

| Role | What it can do |
| --- | --- |
| `state_admin` | Manages access and settings. At the root it also sets up the workspace and manages people. |
| `division_officer` | Coordinates fire response in its unit and below, with the review queues. |
| `range_officer` | Everything field staff can do in its unit and below, plus accepting and assigning cases there and approving or returning field reports from there, never its own. |
| `field_staff` | Reports and follows up on fires in its unit. |
| `district_liaison` | Reads shared operational information in its unit. |
| `community_caller` | Reports a fire in its unit. |

`may_review_report()` in the database is the one rule for who may approve or return a field report.

- `GET /api/v1/workspaces/{slug}/people` lists people with their roles and units, whether they are stopped, and `lastSeenAt` (empty until the first sign-in). It also returns the units, the roles, `accounts` (whether accounts are managed here), `activeAdmins` and `maxRows`.
- `POST .../people` adds one person: `name`, `role` (slug or plain name), `unitPath` and optional `userId` and `phone`. An empty user ID gets one from the name, such as `asha.example`, unused here and in the realm. The answer has the first password.
- `POST .../people/check` reads an `.xlsx` or CSV upload (`file`), pasted text (`{"text": ...}`) or rows (`{"rows": [...]}`) and returns each row with its problems in plain words. Nothing is saved. `POST .../people/batch` adds the rows without problems and returns the added people with their first passwords and the skipped rows. Up to 500 rows; uploads are limited to 2 MB, and each part of a workbook to 8 MB unpacked.
- `GET .../people/template/xlsx` and `.../template/csv` download the sheet to fill in. The workbook has a second sheet with the roles and units.
- `PUT .../people/{id}` changes `name`, `phone`, or `role` and `unitPath` together. A new role replaces the person's roles in the workspace.
- `POST .../people/{id}/reset`, `/stop`, `/start` and `/sign-out` reset the password, stop or start the account, and end a stopped account's sessions.

First passwords are 12 letters and digits without look-alikes, such as `k7mp-2wqa-9tcx`. Keycloak asks for a new one at the first sign-in. The API returns each password once and never stores, logs or audits it. A reset also signs the person out everywhere. If the role cannot be saved, the new Keycloak account is removed again. Nobody can stop, reset or change the role of their own account here, and the last active state administrator cannot be stopped or demoted. The account of someone who also has a role in a workspace the caller does not administer cannot be changed here, only their role and unit in this workspace. A stopped account gets `401` with code `account_stopped` on its next call, whatever token it holds. Every change is in the audit log as `person.*`.

Accounts are managed here only when the API has its own confidential Keycloak client with the service account roles `manage-users`, `view-users` and `query-users` from `realm-management`, and nothing more:

| Setting | Meaning |
| --- | --- |
| `FIMRA_ACCOUNTS_CLIENT_ID` | The client, `open-fimra-accounts` in the development realm |
| `FIMRA_ACCOUNTS_CLIENT_SECRET` or `FIMRA_ACCOUNTS_CLIENT_SECRET_FILE` | Its secret |

Without them, the People page says that accounts are managed in the sign-in server, and invitations work as before. `TestPeopleIntegration` in `make api-test-integration` copies the development realm into a throwaway one, adds people, signs them in through the real sign-in pages with the phone app's client, and resets, stops and starts them.


### Workspace map

`GET /api/v1/workspaces/{slug}` returns the workspace boundary as
`[west, south, east, north]` in degrees (null before a boundary is set) and
`levels` ordered by hierarchy and depth. Each level has a hierarchy slug,
depth, level slug and translated labels keyed by language.

`GET /api/v1/workspaces/{slug}/tiles/reference/{z}/{x}/{y}.mvt` serves
current units, published forest and published exclusions. Add `?outline=1`
to download only the top-level outlines. Empty tiles return 204. Both routes
require a bearer token and a workspace role. Members see the whole reference
map. Tiles are privately cached and revalidated against published version IDs.
The metadata includes a `version` for the published reference layers. The map
checks it once a minute and reloads visible reference tiles when it changes.

### Pull observations and events from the public Fire Map

The agency API reads the public Fire Map at fimra.cloud from the first start,
with no key and no setting. Set `off` for an installation that must send no
request to it; `make api-run` uses `off` unless the URL is set, and the
integration tests and walkthroughs always use `off` with a made-up Fire Map.

```dotenv
FIMRA_PUBLIC_FEED_BASE_URL=https://fire-map-data.example.invalid/published/
FIMRA_PUBLIC_FEED_POLL_INTERVAL=5m
FIMRA_PUBLIC_FEED_STALE_AFTER=30m
```

A root state administrator can also turn it off and on under **Settings**
(`GET` and `PUT /api/v1/workspaces/{slug}/fire-data`, body `{"on": false}`).
Off stops every request, also for the list of states and districts. Every member
can read the time of the newest data, the last try, the last failure and
whether the data is late: older than `FIMRA_PUBLIC_FEED_STALE_AFTER`, or none
yet after a failed read.

Each request sends only `User-Agent: Open-FIMRA-agency`. The snapshot pointer
is asked for again with its ETag, and the files it names are read once, since
they never change. The API pulls the recent public point snapshot and follows
the event change cursor. It clips points to the installation coverage. The
snapshot covers the last 24 hours of published points and follows the public
tree-cover policy. Each point carries its state and district codes, kept in
`detection_places` by connector key.

The configured FIRMS and NOAA NODD live pollers run when the feed is off,
unreachable, stale, or waiting for its first successful sync. Keep the FIRMS
key and NOAA NODD settings in place if you want both direct sources available.
Original connector keys reconcile both arrival orders, so one hotspot makes
one case. Direct FIRMS and NOAA NODD health checks pause while the public feed
is current. A record from the department's own key that waits for its district
is matched when the Fire Map places it.

### Units from a list

First setup asks for the state from the Fire Map's list
(`GET /api/v1/setup/states`). Choosing one saves its districts in
`workspace_districts` and uses the state's box as the workspace area until a
state boundary is published. A typed state code works without the list.

Until the root unit has a shape, a hotspot goes by its district:

- a district listed for one unit goes to the lowest unit listing it;
- a district shared by units waits under **Needs a unit** (`triage`,
  `shared_district`) where they meet, with them suggested for one press;
- a district no unit lists waits at the state (`no_unit`);
- with no units below the state, the state gets every case.

Fire Map points count as in tree cover until the department publishes its own
tree cover map. Units API, for a state administrator at the root:

| Route | Use |
| --- | --- |
| `GET /units` | Levels, units, districts and the ready level sets |
| `POST /units` | Add one unit `{name, level, parent, districts, code}` |
| `POST /units/check`, `POST /units/batch` | Check or add pasted rows `{"rows": [...]}` or an Excel or CSV file, up to 500 units |
| `GET /units/template/{xlsx,csv}` | The sheet to fill in, with a sheet of levels, units and districts |
| `PUT /units/{id}` | Rename, change districts or move `{name, districts, parentPath}` |
| `POST /units/{id}/close` | Close a unit once its units, people and open cases have moved |
| `PUT /units/levels` | Rename levels |
| `POST /units/districts` | Load the district list again |

A unit with cases, reports or settings keeps its place; the answer says to add
a new unit, move the people and close the old one. Units from a map file change
only with a new map file. A map added later keeps a listed unit with the same
code, or else the one with the same name under the same parent; see the geo
worker's import notes.

### Official messages

`GET /official-messages` gives the senders and the district list. Officers who
review cases can add a Forest Survey of India message with
`POST /official-messages`: `source` (`fsi`), `number`, `receivedAt`,
`latitude`, `longitude`, `district` and `place`. It opens a case, or joins the
case of the same fire, and the case shows the source and the number. The same
number twice answers 409 with the case. Nothing claims a live link to FSI.

On an incident, the agency app suggests public events based on shared
observations or the workspace's incident distance and time window. A
supervising officer with access to every member can confirm or reject a link.
The incident list can filter by confirmed links. When public IDs are retired,
the newest decision follows their published successors. Reviews are audited
in the agency database. The importer only makes read requests to the Fire Map.

## Share ground outcomes with the public Fire Map

Sharing starts disabled. A root workspace administrator can enable **Public
outcome sharing** under **Settings → Incident response**. On installations with
more than one workspace, the workspace that enables sharing controls the
setting and supplies the outcomes. The audit log records changes to the
setting and each share or retraction under `public_outcome_sharing.*`.

A supervising officer with access to every incident member can open a confirmed
**Public Fire Map event** link in an incident and select an outcome and
verification date. A burned-area band is optional when burning was confirmed.
The officer can update or retract that outcome from the same incident. An
installation can share one outcome per public event. Rejecting a link or
merging an incident withdraws its outcome. Reporting for a different event
requires a fresh selection. Turning the setting off withdraws all reports.
Enabling it again starts with no shared outcomes.

Keep the signing key outside the static directory and backups subject to the
installation's key access controls. Generate a key with the agency API binary
and give the printed Base64 public key and an agreed installation ID to the
Fire Map operator over a trusted channel.

```sh
fimra public-outcomes -generate-key -key /private/outcome-signing.key
fimra public-outcomes -issuer example-agency -key /private/outcome-signing.key \
  -output /static/ground-outcomes.json
```

Run the second command in the agency profile with the agency database
configuration. Serve only the generated JSON on an installation-controlled
HTTPS URL with `Cache-Control: no-cache` so the publisher can see retractions
as soon as a new snapshot is available. The command replaces the file atomically. Schedule it at least
daily and run it immediately after a correction, retraction or opt-out.
Snapshot sequences increase across exports, including across key rotations.
Each snapshot replaces the installation's entire previous snapshot. The feed
limits active outcomes to 4,096 and fills any spare slots with explicit
retractions. An omitted outcome also counts as withdrawn. The payload contains
only the public event ID, outcome code, verification date, optional area band,
or a retraction, plus the installation ID and snapshot metadata.

For planned rotation, generate a separate key and ask the Fire Map operator
to register it alongside the old key. Export with the new key and keep the
previous key active until the operator confirms receipt. Then revoke the old
key in the registry and retire the private file. If a key is compromised,
ask the operator to revoke it immediately and export with a fresh key.
To end participation, turn off sharing, publish the withdrawal snapshot and
ask the operator to disable the registration before taking down the URL.

The versioned envelope contains the SHA-256 fingerprint of the raw Ed25519
public key, a Base64 payload and a Base64 signature. Ed25519 signs the UTF-8
prefix `open-fimra:agency-exchange:v1`, one zero byte and the exact payload
bytes. The signed payload kind is `event_outcomes`. Signing aggregate extracts
is follow-up work. A separate payload kind can use the same envelope and key
with its own opt-in and publication rules.
