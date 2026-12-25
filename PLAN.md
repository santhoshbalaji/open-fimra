# Open FIMRA — Implementation Plan

**Open FIMRA** stands for **Fire Information for Monitoring, Reporting and Analysis**. It is an open-source platform for fire monitoring in India. One codebase supports two editions.

| | |
|---|---|
| Status | The public Fire Map is live at [fimra.cloud/map](https://fimra.cloud/map/). The agency edition has a public demo with synthetic data. |
| Tech stack | Confirmed (see [section 4.2](#42-tech-stack)) |
| Licence | AGPL-3.0 |

Open FIMRA is an independent open-source project. It is not an official system of the Government of India or of any state government, and it is not affiliated with or endorsed by any government department, the Forest Survey of India (FSI), the National Remote Sensing Centre (NRSC), NASA, NOAA, ESA, the European Union or EUMETSAT.

---

## 1. What the platform does

### Open FIMRA Fire Map

The project hosts Open FIMRA Fire Map as a public, read-only service with no sign-in. It covers satellite-based detection, monitoring and prevention intelligence only. It holds no field data. People can explore satellite hotspots, check source freshness and read or download the published data.

### Agency edition

National and state agencies self-host the existing system for monitoring and field work. The agency edition can consume the Open FIMRA Fire Map feed or poll satellite sources directly. Internal data stays on the agency's own servers.

1. **Collects fire detections** from satellites automatically. NASA FIRMS is the default source and works with a free key. FSI, Bhuvan/NRSC and file uploads plug in through the same connector interface.
2. **Filters detections against forest layers** that each department uploads (Reserved Forest, Protected Forest, Reserved Land, protected areas and similar). Only points inside those layers, or near their edge, reach the operational queue.
3. **Attaches the department's hierarchy** to every point (for example Circle → Division → Range → Beat), along with attributes from the layers it falls in.
4. **Routes each alert to field staff**, who verify it on the ground and report through forms the department designs itself.
5. **Shows the picture on dashboards and maps** at beat, range, division, state and national level.
6. **Exports to GIS formats** and offers live links so QGIS, ArcGIS and other GIS platforms can use the data.
7. **Analyses fires against other layers**: forest type, roads, settlements, terrain, weather, past burns.

The agency edition must prove one loop end to end.

> satellite detection → match against forest boundaries → route to the responsible officer → verify in the field, including offline → review the report → see it on the dashboard and export it to QGIS

## 2. Design principles

These rules shape every module.

- **Configuration, not code.** Hierarchy levels, forms, workflow steps, alert rules and roles are settings a department changes in the admin screens. A second state must be able to adopt the platform without a code change.
- **Nothing is deleted at filtering.** Every detection is kept and tagged as inside forest, near the edge, or outside. Views are filtered; raw observations stay for audit and analysis.
- **Three separate records.** A *detection* is what a satellite saw. An *alert* is a detection that met a department's forest and routing rules. An *incident* is the case a team investigates, which can group many detections over time.
- **History does not change when boundaries change.** Every boundary layer records when each version applies. Each alert stores the boundary version and hierarchy it was matched against.
- **One permission rule everywhere.** A user's role and jurisdiction apply identically to screens, API calls, map tiles, exports, attachments and background jobs.
- **Honest labels.** A satellite hotspot is a possible fire, not a confirmed one, and no detection does not mean no fire. Hotspot counts are never presented as burned area.
- **Runs without outside services.** No licence keys, no paid map services, no data leaving the agency's server unless the agency turns that on.
- **Keep the single-server install small.** A state must be able to run the platform on one virtual machine. Heavier components are optional add-ons.

## 3. Users and deployment models

### 3.1 Users

| User | What they do |
|---|---|
| National administrator | National dashboard, state comparison, national layers, national form templates |
| State administrator | Uploads layers, defines hierarchy, forms, workflows, users and alert rules |
| Supervising officers (circle, division, range) | Monitor their jurisdiction, assign, review and approve reports |
| Field staff (forester, forest guard, fire watcher) | Receive alerts, travel to the point, report from a phone, often offline |
| GIS cell and analysts | Manage layers, run analysis, export, connect desktop GIS |
| Public and researchers | Use Open FIMRA Fire Map to explore satellite hotspots, summaries, methods and downloads |

### 3.2 Deployment models

The agency edition supports three deployment models.

| Model | Description | Who controls the data |
|---|---|---|
| **State standalone** | One state runs its own installation. Expected to be the most common. | The state |
| **National shared installation** | One installation hosts many states as separate workspaces, for states that do not want to run servers. | Each state controls its own layers, forms and staff; national roles see what states grant |
| **National view across state installations** | Separately hosted states send signed, approved extracts to the receiving workspace called the national portal (`db/migrations/00039_national_portal.sql`). | Each state approves the measures and detail level it shares |

Every state-owned row carries a workspace (tenant) identifier, so a standalone install is simply one workspace. For the third model, each state and reporting period has one designated source, so no fire is counted twice.

Forest jurisdiction and civil administration are independent hierarchies. A district can cross several forest divisions and a division can cross several districts, so a point can belong to a beat, a village and a tiger reserve at once.

## 4. Architecture

### 4.1 Overview

Both editions share connectors and normalisation. Each installation polls one coverage area and stores and links detections. A separate step matches the detections to agency workspaces and runs routing and alerts.

Open FIMRA Fire Map ingests detections across India. A publisher writes versioned static files to disk. The CDN serves these files and the Astro site. The beta has no public dynamic API. The public deployment has its own database, credentials, queues, storage and backups, separate from all agency data.

Build reference data outside the repository because the repository guard blocks map-data files. Version each build and keep its manifest. The [reference pipeline](tools/reference-data/README.md) builds tree-cover fractions and the physical basemap. A separate loader versions Survey of India boundaries with Local Government Directory codes in private PostGIS.

Show the last successful poll, newest observation, age of the published data and known coverage gaps for each source. If a source fails, keep the last snapshot and show its original age.

The agency edition uses the following stack.

```
            External sources
   NASA FIRMS · FSI · Bhuvan/NRSC · weather · file uploads
                        │  connectors
                        ▼
┌───────────────────────────────────────────────────────────┐
│ Core API (Go)                                             │
│  ingestion · workspace matching · alerts and              │
│  incidents · workflow · forms · permissions · exports API │
│  vector tiles · OGC API Features · notifications          │
└───────┬──────────────────────┬──────────────────┬─────────┘
        │                      │ jobs             │
        ▼                      ▼                  ▼
┌────────────────┐   ┌───────────────────┐  ┌──────────────┐
│ PostgreSQL +   │◄──│ Geo worker        │  │ File storage │
│ PostGIS        │   │ (Python + GDAL)   │  │ S3 or disk   │
│ data, jobs,    │   │ layer import,     │  │ uploads,     │
│ permissions    │   │ export, analysis  │  │ photos       │
└────────────────┘   └───────────────────┘  └──────────────┘
        ▲
        │                    Identity: Keycloak (OpenID Connect)
┌───────┴──────────────────────────────────────────────────┐
│ Reverse proxy (TLS)                                      │
└───────┬───────────────────┬──────────────────┬───────────┘
        ▼                   ▼                  ▼
   Web app             Mobile app         QGIS / ArcGIS
   (Angular)           (Flutter)          (files or live link)
```

Optional add-ons, each switched on only when needed: a raster tile server for imagery and terrain analysis, and a monitoring stack.

### 4.2 Tech stack

The software is open source and self-hostable. The following defaults apply to the agency edition unless a row refers to the public site.

| Layer | Choice | Why |
|---|---|---|
| Database | PostgreSQL 17 or later with PostGIS, `ltree` for hierarchy paths and partitions for detections | The standard open spatial database. No extra time-series engine is needed. |
| Core API | Go (`pgx`, `chi`, `sqlc`) | One small binary with low memory use on government virtual machines; good at concurrent ingestion during peak season. |
| Background jobs | A job queue stored in PostgreSQL (River for Go jobs; the geo worker claims its jobs from the same database) | No separate message broker to install, secure and monitor. |
| Geo worker | Python with GDAL/OGR, GeoPandas, Shapely, rasterio, exactextract, PySAL | Python has the strongest tools for reading GIS formats, coordinate systems, rasters and spatial statistics. It is confined to layer import, export and analysis. |
| Agency web app | Angular, TypeScript, Tailwind CSS | Strongly typed and maintainable by long-lived teams. |
| Public site | Astro and MapLibre GL JS | Serve static public pages and load the map where needed. |
| Web components | Spartan UI for controls; TanStack Table for data tables; ngx-formly for forms rendered from JSON Schema; Angular CDK for drag and drop; Lucide icons | All free and open source. The drag-and-drop form designer is built in-house on these, because no free ready-made one exists. |
| Maps and charts | MapLibre GL JS; deck.gl for large point sets and time animation; Apache ECharts | No map licence keys; handles hundreds of thousands of points. |
| Mobile app | Flutter, Android first; SQLite on the device; offline map packages | Works offline with GPS and camera, which browser apps do poorly in the field. |
| Vector tiles | Generated from PostGIS by the core API, with the caller's permissions applied, then cached | Map tiles cannot leak data outside a user's jurisdiction. |
| Basemap | Self-hosted PMTiles with compliant India boundaries; optional Bhuvan WMS | No calls to outside map services. The public site can show satellite pictures from NASA GIBS, the Microsoft Planetary Computer and Esri when a visitor asks for them. |
| Raster tiles (add-on) | TiTiler serving Cloud Optimized GeoTIFFs | Needed only when terrain, vegetation or imagery analysis is switched on. |
| GIS links | File exports through GDAL; live read-only **OGC API – Features** from the core API | QGIS and ArcGIS Pro both read OGC API – Features. No separate map server is included; WMS/WFS can be added later if an agency needs them. |
| Identity | Keycloak (OpenID Connect, LDAP/Active Directory, multi-factor) or the agency's own OpenID Connect provider | Agencies can plug in their existing sign-on. |
| File storage | Any S3-compatible store, or local disk on a single server | Agencies use what they already run. |
| Notifications | In-app, email (SMTP), SMS through the agency's gateway, mobile push | Push through Google's service is optional, with a self-hosted alternative. |
| Reverse proxy | Caddy | Automatic TLS, simple configuration. |
| Packaging | Docker Compose first; offline install bundle; Helm chart later | One state server is the first target. |
| Monitoring (add-on) | Prometheus, Grafana, Loki | Standard open tools. |
| Documentation | MkDocs | Simple to host and translate. |

A default single-server install is about seven containers: proxy, web, core API, geo worker, PostgreSQL, Keycloak and file storage.

### 4.3 Decisions made

| Decision | Choice | Reason |
|---|---|---|
| Backend | Go core API; Python only where its GIS libraries are needed | Keeps server load low |
| Web | Astro for the public site. Angular with Spartan UI for the agency edition. | Static public pages and open agency controls |
| Mobile | Flutter | One codebase, works offline with GPS and camera |
| Map server | None in the first version | Analysis runs in PostGIS and the geo worker, and files plus OGC API – Features cover GIS links. A map server for WMS/WFS can be added later. |
| Licence | AGPL-3.0 | Anyone who runs a changed version for users must share those changes and keep the project's credit |
| Database migrations | goose, plain SQL files in `db/migrations` | Readable SQL that a database administrator can review; runs from the Go binary or the command line |
| Developer commands | One `Makefile` at the repository root | One entry point for every part of the repository, with no extra tool to install |
| Web package manager | pnpm | Fast, strict about dependencies |
| Continuous integration | GitHub Actions | Free for public repositories; every check can also run locally through `make` |
| Mobile push | UnifiedPush with a self-hosted push server (ntfy in development); Google's Firebase Cloud Messaging optional | Works without Google services, on the agency's own server; messages are encrypted for the phone and carry no fire details |

### 4.4 Design system

The interface is deliberately calm so that colour is reserved for data.

- **Themes.** Light for offices and field phones in sunlight; dark for control rooms. Each theme's colours are chosen separately.
- **Map symbols.** Colour shows time since detection. Shape shows forest class (inside, near the edge, outside, fixed heat source), so the map stays readable for colour-blind users.
- **Status.** Always an icon and a label, never colour alone.
- **Charts.** Eight colours used in a fixed order, so a data source keeps its colour on every screen.
- **Type.** Inter for all interface text, bundled. Newsreader for public-site editorial headings. IBM Plex Mono for data figures. Hindi and other Indian scripts use the device’s own fonts.
- **Field use.** Touch targets of at least 48 px on the phone app.

**New public design.** A simpler design for the public pages lives in `apps/site/src/look`. Each screen has one large number, one sentence and one short list, set in IBM Plex Sans. Strong colour is only for fire. Place pages open on the last 24 hours. The map is the home page. It draws official boundaries, tree cover and fires together: one mark for each group of hotspots, and the joined satellite pixels close in. A place is never filled with a fire colour. The public build uses the design when `NEW_LOOK` is 1. When it replaces the current pages, its colours and type move into the shared tokens.

Tokens are in [docs/design-system/tokens.json](docs/design-system/tokens.json), with a visual reference in [docs/design-system/preview.html](docs/design-system/preview.html).

### 4.5 Public site

The public site lives in `apps/site` and uses Astro. The Angular app in `apps/web` is agency-only. Shared packages hold data formats, design tokens, map style and wording.

| Route | Purpose |
|---|---|
| `/` | Fire map of India. The side panel opens on Top districts, with States and My places one tap away. Choosing a district shows its forecast and observation times. Season compares matched complete days. |
| `/map` | Earlier map links open the same map and accessible list, keeping the chosen view |
| `/places` | Sort states and union territories by recent and seasonal activity |
| `/places/<state>/<district>` | State and district activity, observations by day and season comparisons |
| `/season` | National VIIRS season curves, monthly counts and archive coverage |
| `/agency` | Agency edition overview |
| `/agency/deploy` | Self-hosting guide |
| `/agency/integrate` | Feed and integration guide |
| `/methods` | Sources, methods and limitations |
| `/data` | Downloads, freshness, licences and credits |
| `/design` | Design system and component examples |

Use one design system and one token source for the public site, agency app, map styles and charts. Lead every public page with live data. Use illustration only to explain a method, and only on /methods. Provide still and reduced-motion fallbacks and text descriptions.

Meet WCAG 2.2 AA in light and dark themes. On a phone, the first load is at most 250 KB for the page frame and 650 KB in total for the map page.

## 5. Modules

### 5.1 Fire data ingestion

**Connectors.** Each source is a plug-in with four parts: a settings form, a connection test, a fetch step and a step that converts records to one common detection format. Administrators enable sources under *Settings → Data sources*, which shows the last run, records fetched and errors.

| Source | How it connects |
|---|---|
| **NASA FIRMS** (default) | Area API polled with a configurable cadence and product list over a rolling window. NOAA-20 and NOAA-21 VIIRS are primary. The MODIS product continues with Aqua. Suomi NPP and Terra are retired as live sources, and their historical records remain available for import and linking. Backfill uses standard-processing data. Feed health reports the delay from observation to first sighting and workspace match by satellite. |
| **NOAA VIIRS Enterprise Fire** | Optional anonymous NODD feed for the NOAA-20 and NOAA-21 375 m I-band products. Link matching FIRMS records to the first arrival and measure observation-to-first-seen latency by source. |
| **Copernicus Sentinel-3 SLSTR** | Optional near-real-time Standard MWIR fire radiative power feed from Sentinel-3A/B via the Copernicus Data Space Ecosystem. Adds morning and night passes, with separate observations grouped into existing incidents and feed latency measured per satellite. |
| **Meteosat-9 SEVIRI** | Optional EUMETSAT LSA SAF MSG-IODC FRP-PIXEL Demonstration feed. Poll for new scans. Show coarse forest fire candidates as search footprints, and link corroborating polar or field observations to the same case. |
| **FSI** | No open self-service API. Three modes: a feed under an agreement with FSI, a parser for FSI's alert emails (KML/CSV), and manual file upload. Large-fire references are kept where supplied. |
| **Bhuvan / NRSC** | Enabled once the agency has confirmed access and usage terms with NRSC. File import and map overlays until then. |
| **Files and field reports** | CSV, KML, GeoJSON and GeoPackage upload with saved column mappings. Field staff can also report a fire they see before any satellite does; later detections are linked to it. |

**NASA FIRMS setup for an agency.**

1. Request a free MAP_KEY at `https://firms.modaps.eosdis.nasa.gov/api/map_key/` using a department mailbox, not a personal address. The key arrives by email.
2. Paste the key into *Settings → Data sources → NASA FIRMS*. It is stored encrypted and never shown again. The key appears in the request URL, so it is removed from all logs.
3. Choose the satellites and press *Test connection*. The installation requests the bounding box of its coverage area. By default the area is the union of workspace boundaries and their configured margins. Set an explicit box for India-wide ingestion.
4. Each installation uses its own key. No shared key ships with the code. Keep polling within NASA's per-key transaction limit.

Before a key is entered, an installation can show recent fires from NASA's public regional files.

**Safe to repeat.** Every import can be re-run without creating duplicate detections, alerts or notifications. Detections from different sources are all kept. Where two sources report the same satellite observation, they are linked and shown as "also reported by", not as independent confirmation, because FSI, NRSC and NASA often process the same satellite pass.

**Feed health.** The installation records the latest successful fetch, newest observation and delay by source and satellite. Each agency workspace applies its own feed-health thresholds and fire season. Silent failure in peak season is the largest operational risk.

**Geostationary watch.** A first Meteosat hit goes to the control-room watch list with all overlapping beat candidates. Repeated hits in two of three valid consecutive scans can raise a duty alert for review. An independent point within the footprint can confirm the case and supply its location. Track scan availability separately from the latest fire detection.

**Satellite passes.** Predicted overpass times are shown so control rooms know when the next detections are due.

### 5.2 Layers and hierarchy

**Upload.** A GIS officer can turn a dataset into a working layer without a developer.

1. **Import.** GeoPackage (preferred), zipped Shapefile, KML/KMZ, GeoJSON, File Geodatabase and CSV. An existing WFS or ArcGIS feature service can be linked and synced on a schedule.
2. **Check coordinates.** Indian datasets arrive in many coordinate systems and often without a projection file. The officer confirms the system against an on-map preview. Everything is stored in WGS 84; areas are computed in a suitable India projection (EPSG:7755).
3. **Check geometry.** Invalid shapes are repaired, and overlaps or gaps between neighbouring units are listed for review.
4. **Give it a role.** Forest eligibility layer (decides which points count), hierarchy layer (decides who is responsible), exclusion layer (known heat sources such as kilns and factories) or analysis layer.
5. **Map the attributes.** Choose the name, code and parent-code fields, and any other attributes to copy onto each fire point.
6. **Preview, then publish.** Past detections are replayed against the draft so the officer sees what would be included, excluded or reassigned. Publishing creates a new version with a record of when it applies.

**Hierarchy.** Each workspace defines its own levels with local-language labels. Presets cover common patterns, such as `State → Circle → Division → Range → Beat` and variants with Sub-Division, Section or Compartment. Several hierarchies run side by side (territorial, revenue, protected area). Where a layer has no parent code, the parent is worked out from the map and conflicts go to a review queue.

**Basemaps.** The default agency basemap uses compliant boundaries. Open FIMRA Fire Map shows Survey of India boundaries as pictures. The repository guard blocks map-data files outside synthetic data and test fixture folders.

### 5.3 Spatial filtering and enrichment

After the shared observations are stored and linked, each workspace matches the new detections. Publishing a layer can replay detections already in the store within the requested replay window. Existing alerts keep their routing and workflow history. The matching step applies:

1. **Area check.** Keep points inside the workspace boundary plus a small margin.
2. **Forest class.** Each detection gets one class:
   - **Inside forest:** the point is inside a published forest layer.
   - **Near the edge:** outside, but within a buffer the department sets. A satellite pixel covers about 375 m (VIIRS) or 1 km (MODIS), so a fire at the forest edge often reports just outside it.
   - **Outside:** kept for analysis, not sent to the operational queue.
   - **Suspected fixed heat source:** inside an exclusion layer, or a spot that repeats outside the fire season.
3. **Hierarchy.** One spatial join adds every level of every hierarchy and stores it as a snapshot on the alert.
4. **Attributes.** Forest name and legal status, compartment, forest type, vulnerability class, distance to the nearest road or settlement, and weather where available.
5. **Routing.** *Inside forest* alerts go straight to the responsible unit. *Near the edge* alerts go to a review queue by default, so field staff are not flooded; a department can change this.
6. **Incident grouping.** Detections close in space and time are suggested as one incident. Officers can merge or split. Large-fire rules are configurable.

Points on a shared boundary, in overlapping units, or inside forest with no mapped unit go to a designated triage queue.

### 5.4 Workflow, forms and field reporting

**Workflow.** A configurable sequence of steps with roles, required forms, time limits and escalation. The default is:

```
New → Acknowledged → Team sent → Reached site → Controlled → Extinguished
    → First report → Final report → Verified → Closed
Other outcomes: false alarm · duplicate · controlled burn · not reachable
```

Every step is logged with user, time and location. Response times come from these logs.

**Form builder.** "Hierarchical" means two things, and both are supported:

- **Hierarchy of ownership.** A national body publishes a template with core fields. A state adopts and extends it. A circle or division adds a section if the state allows. Forms can be limited to parts of the hierarchy, such as a form used only inside tiger reserves.
- **Hierarchy of structure.** Sections, sub-sections, repeating groups (teams, equipment, affected compartments) and multi-stage forms tied to workflow steps.

Field types include text, number with units, date and time, single and multiple choice, cascading lists, GPS point, walked track and drawn polygon (burnt area is computed), photos, signature, file, calculated fields and values filled in from the alert. Forms support conditions, validation and translated labels.

Each form is stored as a JSON Schema plus a layout description. Published versions never change; every submission records the version it used. Each published form gets a flat database view so its fields can be charted and exported like ordinary columns. Forms can be imported from and exported to XLSForm, which many departments know from ODK.

**Starter pack.** The platform ships with a ready set based on common state practice: control-room dispatch, first (flash) report, final report, patrol log and manual fire report. Departments use it as is, edit it or replace it.

**Mobile app.** The Flutter app holds assigned alerts, forms, jurisdiction layers and offline maps on the device. Submissions and photos queue separately and sync when a signal returns. The server decides workflow state; attachments are never overwritten. Offline data can be wiped remotely if a phone is lost.

**Notifications.** Rules decide who is told about what. Channels are in-app, email, SMS and push. SMS templates must be registered under India's DLT rules by the deploying agency.

### 5.5 Dashboards

- **Control room.** Detections today by class, active incidents, alerts past their time limit, pending reports, median response time, feed health, the map with a time slider, and a filterable alert queue. Map, charts and table share the same filters.
- **Seasonal and comparative.** Cumulative season curves against earlier years, breakdowns by unit, source, forest type and hour of day, density and recurrence maps.
- **Operations.** Report completion per division, response-time distribution per range.
- **National.** State comparison with normalised measures, showing which states are reporting and where data is missing.

Counts of detections, routed alerts, incidents and confirmed fires are always shown separately. A low-bandwidth map mode, colour-blind-safe palettes, a keyboard-accessible table view and printable situation reports are included.

### 5.6 Export and GIS links

- **File export** of any filtered view: GeoPackage (recommended), Shapefile, KML/KMZ, GeoJSON, FlatGeobuf, CSV and Excel. Each export includes hierarchy fields, form answers and a note of source, filters, coordinate system and time.
- **Live link:** a read-only OGC API – Features service with scoped keys, tested against the QGIS and ArcGIS versions agencies use. WMS and WFS are not part of the first version.
- **API and webhooks** for state dashboards and other government systems.
- **Scheduled exports** to a file location the agency chooses.

### 5.7 Analysis

Delivered in stages.

| Stage | Tools |
|---|---|
| **First** | Overlay and summarise (fires by forest type, legal status, protected area, unit). Proximity (distance to roads, settlements, water, fire lines). Recurrence (how many seasons each area burned). |
| **Next** | Terrain and vegetation sampling from rasters. Statistically significant hot-spot detection. Weather at the time of each incident. Saved, repeatable analysis recipes. |
| **After 1.0** | Burnt-area mapping from Sentinel-2 imagery compared with field polygons. Risk zoning. Fire-danger outlook from weather forecasts. |

Every analysis run saves its inputs, layer versions and settings so it can be reproduced. Burned hectares come only from field-drawn perimeters or validated burnt-area products.

### 5.8 Fire tracking on Open FIMRA Fire Map

Compute tree-cover share across each satellite pixel's footprint. Compare the share with a threshold calibrated on the backfill. Use the label “Tree cover (ESA WorldCover 2021)”. The agency edition keeps its existing point-based routing and can use these shares as extra evidence.

VIIRS leads event tracking. Group adjacent pixels within each pass. Link each cluster to an event using a distance allowance for spread between passes. Calibrate the distance and gap thresholds on the backfill and test for chains that merge unrelated fires. A coarse pixel can join a unique match, but can never bridge events or shape their outlines.

Use orbit predictions for expected passes. Until there is clear-sky evidence, report “not seen in N expected passes, cloud unknown”.

Open FIMRA Fire Map assigns authoritative event IDs and publishes revisions and merges. Agencies using direct sources keep provisional IDs and reconcile them when the feed is available.

Run imagery analysis only for events above a size threshold. Keep the evidence crops, masks, outputs and checksummed manifests. The manifest records source IDs, processing baselines, retrieval times and code and settings versions. Apply the 30-day rule only to regenerable full scenes after storing the evidence.

## 6. Permissions, security and compliance

### 6.1 Agency safeguards

- **Access.** Roles are granted at a point in the hierarchy. The rule is enforced in the API and again inside the database, and is tested across screens, tiles, exports and attachments.
- **Audit.** Logins, changes, workflow steps and exports are recorded in an append-only log.
- **Personal data.** Staff names and phone numbers are personal data under the Digital Personal Data Protection Act. They are kept to a minimum, access-logged and never included in public or national summaries. Location data is stripped from photos before any public release.
- **Hosting.** Designed for State Data Centres, NIC and approved cloud providers. No usage data is sent anywhere.
- **Government requirements.** The operations guide covers CERT-In directions for log retention, synchronised clocks and incident reporting, a pre-launch security audit and GIGW 3.0 accessibility. The deploying agency confirms which rules apply to it.
- **Software supply chain.** Signed container images, a published component list for each release and automated dependency scanning.
- **Backup.** Database backups with point-in-time recovery, file storage backup and a rehearsed restore of both together.

### 6.2 Publication policy and rights register

- Clip detections to India on the server. Publish points for detections in tree cover and only aggregates for other fires.
- Show India, its states and its districts on public maps from Survey of India boundaries only, drawn as pictures and with credit. Show no borders or names for other countries. Never publish the boundary shapes. Assign state and district names on the server and publish them with Local Government Directory codes.
- Use “satellite hotspot” in public. Reserve “alert” for agency workflows. Every public page carries a non-official notice such as “Independent satellite monitor. For official guidance, consult the responsible authorities.” Get legal review before issuing public notices.
- Publish in English first and add Hindi in v1.
- License the project's own derived output under CC BY 4.0. Preserve source provenance and include per-dataset licences and credits with the relevant displays and downloads. Follow source terms for any content drawn from them.
- Keep the protected-area layer out until its publisher permits its use. Keep public access logs for 30–90 days and state the retention in the privacy notice.

| Dataset | Licence or terms | What Open FIMRA Fire Map may publish |
|---|---|---|
| NASA FIRMS | Open, with citation | Detections and derived products with the required citation |
| NOAA VIIRS via NOAA Open Data Dissemination (NODD) | Public domain | Detections and derived products with source credit |
| NOAA GFS 0.25° via [NODD](https://registry.opendata.aws/noaa-gfs-bdp-pds/) | Public domain | Modelled weather summaries with credit to NOAA/NCEP and NOAA Open Data Dissemination. Identify the summaries as processed by Open FIMRA. |
| Copernicus Sentinel | Free to use with attribution | Modified output with the credit “Contains modified Copernicus Sentinel data” |
| CelesTrak General Perturbations (GP) | [CelesTrak Usage Policy](https://celestrak.org/usage-policy.php). Request compressed CSV for current GP, cache it locally and allow at least two hours between requests for the same data. Use the [historical request form](https://celestrak.org/NORAD/archives/request.php) for archive imports. | Store elements with provenance and derive private pass predictions. Keep raw elements and predictions out of public outputs in this slice. |
| Copernicus DEM GLO-90 | [Copernicus DEM GLO-30/GLO-90 licence](https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf#page=19) | Relief and derived terrain metrics with the WorldDEM-90 attribution and liability notice recorded in the reference manifest |
| EUMETSAT LSA SAF | CC BY 4.0 | Permitted products and derivatives with attribution. Add Meteosat after the initial setup. |
| ESA WorldCover 2021 v200 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Tree-cover and land-cover class fractions with attribution to the ESA WorldCover project and credit for the modified Copernicus Sentinel data |
| Natural Earth physical vectors | Public domain | Land, coastline, water features and physical labels |
| NOAA NCEI ETOPO | CC0 1.0 | Derived hillshade with source credit |
| OpenStreetMap | ODbL | Use in the basemap with attribution and follow ODbL share-alike requirements for derived databases |
| Google Open Buildings | CC BY 4.0 or ODbL | Publish derived products with attribution under the chosen licence and its terms |
| World Database on Protected Areas (WDPA) | Display only, no redistribution | Keep off Open FIMRA Fire Map until the publisher permits display. Exclude source data from downloads and feeds. |
| Survey of India | No sharing with foreign individuals or entities except as permitted by law | Keep the shapes on the server. Publish the assigned names and codes, and boundary pictures with credit. The project owner approved the pictures. Legal review is still open. |

## 7. Deployment and operations

Open FIMRA Fire Map starts on a single machine run by the project, with a CDN in front. Keep its public environment separate from agency installations. Test a restore and a cold-cache load before launch.

Agency deployment options follow.

| Target | What ships |
|---|---|
| Single server (most states) | Docker Compose bundle, install script and a first-run wizard |
| Restricted networks | Offline bundle with all images and the basemap. Only the ingestion service needs an outbound route, to the data sources alone. |
| National or high availability | Helm chart for Kubernetes, after the first state release |

**First-run wizard.** Choose state or national mode → pick a hierarchy preset and upload layers → connect NASA FIRMS → switch on the starter forms → invite officers.

**Starting sizes**, to be confirmed by load testing: a small state on one server with 8 CPU cores, 32 GB memory and 500 GB of fast disk; a large state on separate application and database servers.

**Releases.** Keep the previous long-term-support release supported. Hierarchy, forms, workflows and notification rules export as configuration packs, so one state can start from another's setup.

## 8. Data model outline

```
workspaces, settings
hierarchies, hierarchy_levels, units (path, geometry, valid from/to)
layers, layer_versions, layer_features, remote_layer_sources
connectors, connector_settings (encrypted), ingest_runs
detections (partitioned), detection_links (same observation, other source)
detection_matches (workspace, forest class, unit, hierarchy snapshot, attributes)
alerts, incidents, incident_members
workflow_templates, workflow_steps, workflow_instances, step_log
forms, form_versions, form_assignments, submissions, attachments, approvals
users, roles, role_assignments (role at a hierarchy path)
notification_rules, notifications, devices
analysis_recipes, analysis_runs, exports, api_keys, webhooks
federation_peers, federation_outbox
jobs, audit_log
```

Detections are shared; matches are per workspace. This lets one national installation serve many states from a single copy of the satellite data.

## 9. Repository layout

```
open-fimra/
├── apps/
│   ├── site/           Astro public site and Open FIMRA Fire Map
│   ├── web/            Angular agency web app
│   └── mobile/         Flutter field app
├── services/
│   ├── api/            Go core API, ingestion, matching, workflow, tiles
│   └── geo-worker/     Python layer import, export and analysis
├── packages/
│   ├── connectors/     connector specifications and fixtures
│   ├── form-schema/    form format and validators
│   └── starter-pack/   default hierarchy presets, forms and workflow
├── deploy/             compose, offline bundle, helm
├── db/                 migrations
├── seed/               synthetic demo state: no real agency data
└── docs/               design system; admin, field user, operations and API guides
```

## 10. Roadmap

### 10.1 Agency edition

The phases run in order. Each one ends when its condition is met.

| Phase | Delivers | Done when |
|---|---|---|
| **0. Foundations** | Repository, build pipeline, sign-in, base data model, install skeleton, synthetic demo data | A fresh install gives a login and an empty map |
| **1. Detect, filter, notify** | FIRMS connector and backfill, layer upload with versions, hierarchy, classification, alert map and queue, default workflow, notifications, basic dashboard, file exports, first-run wizard | A pilot state runs it beside its current system and the two agree on which beat each fire belongs to |
| **2. Field reporting** | Form builder, starter pack, mobile app with offline sync, FSI and Bhuvan connectors, incident grouping, live GIS link, situation reports | Field staff in two or three divisions validate offline reporting in a pilot |
| **3. Realistic operations and national view** | Configurable jurisdiction and duty coverage, incident response and reporting, a richer synthetic demo, approved state extracts and a national portal | A pilot state validates routing and response against its agreed sample, and national recipients validate an approved extract, a correction and the access rules |
| **4. Second state and analysis** | Thematic and raster layers, first two analysis stages, national shared installation, configuration packs | A second state with a different hierarchy goes live with no code change |
| **5. Hardening and 1.0** | Offline bundle, Helm chart, load tests and security audit | Version 1.0 long-term-support is released |

**Release gates.** No release ships unless:

- replaying a feed creates no duplicate alerts or notifications;
- a reference dataset with holes, shared edges, overlaps, changed boundaries and missing codes classifies as expected;
- permission tests pass for detail views, tiles, exports and attachments;
- an offline submission interrupted mid-sync arrives as one report;
- a restored installation recovers both case history and its photos;
- FIRMS processing meets its latency target at the 95th percentile.

### 10.2 Open FIMRA Fire Map

| Release | Phases added | Delivers |
|---|---|---|
| Beta | 0 and 1 | Foundations and live satellite hotspots from NOAA, FIRMS and Sentinel-3, with summaries, freshness and downloads. |
| v1 | 2 and 3 | Fire events, the agency feed link and Hindi. Add Meteosat for monitoring large fires after the beta. |
| v1.x | 4 and 5 | Imagery evidence, public notices and prevention intelligence. |

The beta uses published files only. Event data, the dynamic API, notices, webhooks, imagery, protected areas, buildings and Meteosat are outside beta scope.

Before beta, check that map, summaries and downloads come from the same snapshot and match the database. Measure the delay from ingestion to publication and meet the phone load budgets. Show stale sources and coverage gaps. Test recovery from a backup.

## 11. Testing

- **Spatial reference tests:** synthetic polygons and points with known expected results.
- **Connector tests:** recorded responses from each source, plus a live check against FIRMS.
- **Offline tests:** interruption, duplicate retries, conflicting edits, form updates while a device is offline.
- **Load tests:** peak-season ingestion and concurrent dashboard users.
- **Field trials:** each release is tried by forest guards on low-end Android phones with poor signal.

## 12. Open-source governance

- **Licence.** AGPL-3.0 for code. Agencies may use and change the platform freely. Anyone who runs a changed version for users over a network must offer those users the source of that version, and must keep the attribution set out in the [NOTICE](NOTICE) file. Agency data and provider content stay under their own terms.
- **India focus.** The product is designed for India. An open-source licence cannot restrict where others use the code, so "India only" describes the project's focus, not a legal limit.
- **Clean start.** This repository contains no code, data, logos or forms from any existing government system. Anything reused from one needs the owner's permission first.
- **No real data in the repository.** Forest boundaries, staff details and field reports stay on agency servers. Demo data is synthetic.
- **Shared standards.** The detection format, hierarchy pack format and form format are published so other Indian systems can exchange data without using this platform.

## 13. Risks

| Risk | Response |
|---|---|
| FSI or Bhuvan access is delayed | FIRMS, email parsing and file upload support initial use |
| Poor-quality state layers | Import checks, preview before publishing, versioning, and GIS support during onboarding |
| Non-compliant map boundaries | Compliant default basemap and a block on committing other boundary files |
| Weak field connectivity | Offline-first mobile app, SMS, small data transfers |
| Agencies lack server staff | One-command install, offline bundle, national shared installation and long-term-support releases |
| Silent ingestion failure in peak season | Feed-health alerts and more than one source |
| Too many alerts for field staff | Edge detections go to review by default; exclusion layers; incident grouping |
| Scope growth | A small core plus optional modules. Patrolling, equipment and watcher registers are modules, not core. |
| The name suggests an official system | Clear statement of independence in the README and on the website |
| AGPL-3.0 makes departments or their contractors hesitant | Plain-language explanation of what the licence requires, in the documentation |

## 14. Facts and access to confirm

These are not yet verified and are checked before Phase 1 starts.

- Whether NASA's public regional fire files can be used for the no-key quick start, and under what terms.
- The current state of the FIRMS country endpoint. The plan relies only on the area endpoint.
- FSI and NRSC access routes, data formats and redistribution terms, through a state nodal officer.
- Which S3-compatible store to bundle by default.
- Trademark, domain and organisation-name availability for "Open FIMRA".

## 15. Next steps

Work is built in thin slices. Each slice is a separate pull request and ends when its condition is met.

### 15.1 Agency edition

#### Walking skeleton (complete)

A fresh install gives a login and a map with a synthetic forest, and fills that map with classified detections.

| # | Slice | Delivers | Done when |
|---|---|---|---|
| 1 | Repository skeleton | Folder layout from section 9, `Makefile`, development Compose stack (PostGIS and Keycloak), continuous integration, contribution guide. Give the CI Android build 8 GB and 4 CPUs. Merged in #130. | `make dev` starts the stack and continuous integration passes |
| 2 | Base data model | Migrations for workspaces, hierarchy units (`ltree`), layers and versions, partitioned detections, detection matches, jobs and audit log | Migrations apply and roll back cleanly |
| 3 | Synthetic demo state | A generator in `seed/` for a fictional state with circles, divisions, ranges, beats and forest polygons, including holes, shared edges, overlaps and missing codes | Output is reproducible, and it doubles as the spatial reference test set |
| 4 | Core API skeleton | Go service with health check, OpenID Connect token checks, roles at a hierarchy path, and the job queue | A signed-in request returns the caller's units; an anonymous one is refused |
| 5 | Web shell | Angular app with Tailwind, Spartan UI, the design tokens, the logo, sign-in and a MapLibre map of the demo layers | A fresh install gives a login and a map (Phase 0 complete) |
| 6 | Core loop | FIRMS area connector, de-duplication, classification (inside, near the edge, outside, and the beat), permission-filtered vector tiles, and the alert map styled by fire age | Replaying a feed creates no duplicates, and every reference point lands in its expected beat |

#### Rest of Phase 1 (built)

These slices finish building roadmap phase 1 (section 10). All nine are built. They ran in three waves. Slices in the same wave were independent of each other. Phase 1 itself ends only when its condition in section 10 is met: a pilot state runs the platform beside its current system and the two agree on which beat each fire belongs to.

| # | Wave | Slice | Delivers | Done when |
|---|---|---|---|---|
| 7 | A | Layer import | Geo worker service (Python with GDAL) that turns an uploaded GeoPackage, zipped Shapefile, GeoJSON or KML into a draft layer version: coordinate system check, geometry repair, overlap and gap report, attribute mapping, hierarchy building from parent codes or from the map, and a review list of problems | Uploading the demo state's source files gives draft versions that match `seed/demo-state/load.sql`, and every deliberate defect appears in the review list |
| 8 | B | Layer publishing | Preview that replays past detections against a draft and shows what would be included, excluded or reassigned; publishing; re-matching of recent detections; layer screens in the web app | Publishing a changed beat layer moves the affected detections to their new beat, and past alerts keep the beat they had |
| 9 | A | Alerts and queue | Alerts created from matches: *inside forest* routed to the responsible unit, *near the edge* to a review queue, triage cases to a triage queue; a filterable alert queue beside the map | Each reference detection produces the expected alert and queue, and replaying a feed creates no second alert |
| 10 | B | Default workflow | Workflow templates, steps, instances and step log with roles, time limits and the default sequence and outcomes from section 5.4; actions on an alert in the web app | An alert can be taken from *New* to *Closed* by the right roles only, and every step is logged with user, time and location |
| 11 | C | Notifications | Notification rules; in-app and email channels (a local mail catcher in development); one notification per alert and recipient | A new alert notifies the responsible officers once, and a replayed feed notifies no one again |
| 12 | B | Control-room dashboard | Detections today by class, active alerts, alerts past their time limit, feed health per source, and the map and queue sharing the same filters | The dashboard's numbers match direct database counts for the demo data, for each demo user |
| 13 | B | File exports | Export of any filtered view to GeoPackage, Shapefile, KML, GeoJSON and CSV through the geo worker, with hierarchy fields and a note of source, filters and time; permission checks and audit | An export opens in QGIS with the expected fields, and contains only what the user may see |
| 14 | A | FIRMS backfill and feed health | Backfill from FIRMS standard-processing data, feed-health checks, and an alert to administrators when a source goes quiet in fire season | A backfill of the demo fixtures is safe to repeat, and a silent source raises a feed-health alert |
| 15 | C | First-run wizard | Encrypted settings (including the FIRMS key), and the wizard from section 7: mode, hierarchy preset, layer upload, FIRMS connection, starter forms switched off for now, and inviting officers | A fresh install reaches a working alert map using only the wizard |

Wave A started together. Wave B needed slice 7 for slices 8 and 13, and slice 9 for slices 10, 12 and 13. Wave C needed wave B. Migrations are numbered in the order the slices were merged, and a new migration always takes the next number after the highest on `main`.

Alongside the build:

- Request a FIRMS key on a department mailbox and start access conversations with FSI and NRSC.
- Confirm the facts in section 14.
- Write the form format specification, using the starter-pack forms as the first examples (slice 16 in phase 2).
- Agree with a pilot state how the side-by-side comparison with its current system will be run, since that is the condition for finishing phase 1.

#### Phase 2: field reporting (planned)

These slices build agency roadmap phase 2 (section 10). They run in four waves. Slices in the same wave are independent of each other. Phase 2 ends when field staff in two or three divisions validate offline reporting in a pilot.

| # | Wave | Slice | Delivers | Done when |
|---|---|---|---|---|
| 16 | A | Form format | The published form format in `packages/form-schema`: a JSON Schema for the form itself, a layout description, the field types and conditions from section 5.4, translated labels, and validators in Go (for the core API) and TypeScript (for the web app), with shared test cases | Every example form passes both validators, every broken example fails both with the same plain-English message, and the specification is written |
| 17 | A | Incident grouping | Incidents and incident members: alerts close together in space and time join one incident, which keeps its own workflow and links its alerts; an incident view beside the alert queue | The reference clusters group as expected, a replayed feed changes no incident, and permissions follow the incident's units |
| 18 | A | Live GIS link | Read-only OGC API – Features from the core API for detections, alerts, incidents and published layers, filtered by the caller's grants, with personal access keys for desktop GIS | QGIS and `ogrinfo` read the collections with a personal key, and a user sees only what the web app shows them |
| 19 | A | Field app shell | The Flutter app in `apps/mobile`, Android first: sign-in with PKCE, the caller's workspaces, assigned alerts on a list and a map of their jurisdiction, alert details and workflow steps online. It builds and tests in a container, so no Flutter install is needed | A demo beat guard signs in on an emulator or a test build, sees only their alerts, and can acknowledge one |
| 20 | B | Forms on the server | Forms, versions, assignments to workflow steps and parts of the hierarchy, submissions, attachments on local disk or S3-compatible storage, approvals, and a flat database view per published version. Report steps of the workflow need their assigned form | A first report submitted for an alert moves it to the next step, the flat view returns its fields, and attachment access passes the permission tests |
| 21 | B | XLSForm import and export | Conversion between the form format and XLSForm in the geo worker, for departments that know ODK | The starter-pack forms survive a round trip, and unsupported XLSForm features are listed in a review report |
| 22 | B | Field phone notifications | Device registration, push notifications for new assigned alerts through a self-hosted service, with Google's service optional, and a remote wipe flag | A new alert reaches the responsible guard's phone once, and a wiped phone removes its offline data on its next contact |
| 23 | C | Starter pack | Control-room dispatch, first report, final report, patrol log and manual fire report forms in `packages/starter-pack`, switched on from the first-run wizard | A fresh install turns on the starter pack from the wizard and can take an alert through the full default workflow with its forms |
| 24 | C | Form designer | Drag-and-drop form designer in the web app with sections, repeating groups, conditions, preview and publishing; national, state and division templates that extend each other where allowed | A state extends a national template, publishes it, and an earlier submission still shows with the version it used |
| 25 | C | Forms in the web app | Filling forms on workflow steps, viewing and approving submissions, and listing submissions with the same filters and exports as alerts | A division officer approves a first report, and an export of submissions contains only what the officer may see |
| 26 | C | Offline field reporting | Forms, assigned alerts and jurisdiction layers stored on the phone; submissions and photos queued separately and synced when a signal returns, with server-decided workflow state and attachments that are never overwritten | An offline submission interrupted mid-sync arrives as one report with all its photos, which is a release gate in section 10 |
| 27 | D | Situation reports | Printable reports by reporting period for any unit: counts, incidents, response times, report status and a map, as PDF and as a web page | A report's numbers match the dashboard and the database for each demo user |
| 28 | D | FSI and Bhuvan connectors | Connectors for the FSI and Bhuvan fire products in their confirmed formats, with de-duplication against FIRMS through detection links | Recorded responses in each confirmed format ingest, link to the matching FIRMS records, and a replay creates no duplicates |

Wave A starts together. Wave B needs slice 16 for slices 20 and 21, and slice 19 for slice 22. Wave C needs slice 20, and slice 26 also needs slices 19 and 22. Wave D needs slices 17 and 20. Slice 28 also waits for the FSI and NRSC access and formats in section 14. Until then, staff can record a fire reported by another source with the manual fire report form. Migrations keep the rule from phase 1: a new migration always takes the next number after the highest on `main`.

All form, field and report data in the repository, including the starter pack, the tests and screenshots, stays synthetic.

#### Phase 3: realistic operations and national view (planned)

These slices build roadmap phase 3 (section 10). A control room can follow one case from the first report through response and assessment, and the state can approve what goes to the national workspace in section 3.2. Workspaces opt in to the extended workflow. The existing hierarchy presets, workflow steps, published form versions, submissions and starter pack continue to work. The public starter forms and demo data stay generic and synthetic.

| # | Wave | Slice | Delivers | Done when |
|---|---|---|---|---|
| 29 | A | Jurisdiction and boundary versions | Extend `hierarchy_levels` and `units` with an optional sub-division between division and range and an optional section, block or round between range and beat, with local labels and branches that can skip either level. Link `layers`, `layer_versions` and `layer_features` to show protected areas with core and buffer, civil districts, blocks and villages, community or committee coverage and neighbouring states. Extend `detection_matches`, `alerts` and frozen export rows to record the boundary versions in force at observation time and preserve the original dispatch assignment. | A branch can omit either level and existing unit grants still work. A case can show all its overlay matches, and an export made after a boundary transfer uses the boundaries in force when each observation was made, including for late arrivals. |
| 30 | B | Dispatch responsibility and duty coverage | Build on alert routing, `role_assignments` and `audit_log`. Give each routed alert a designated lead unit and supporting units under dated precedence rules. Keep all candidates, send unresolved overlaps to triage and record overrides and transfers with reasons. Add duty and service-area records for control rooms, squads and fire watchers. Staff keep their home units and use scoped permissions for the places and shifts they cover. | A duty officer can explain which rule assigned an overlapping alert, hand it over and request cross-unit support. A change of shift takes effect without moving a staff member in the hierarchy. |
| 31 | C | Intake and incident response | Extend manual fire reports, `alerts`, `incidents` and `incident_members` so reports by phone, radio, staff and the public can open or join the same case as later satellite alerts. Keep source records and per-alert dispositions. Extend `workflow_templates`, `workflow_transitions`, `workflow_instances`, `step_log` and notification rules for acknowledgement, assignment, dispatch with estimated arrival, arrival and a short flash update while active, repeated updates, separate *Controlled* and *Extinguished* steps, watch and authorised reopening. Record actual, estimated and sync times separately. Configure response targets and overdue escalation by season. Give false alarm, duplicate, non-forest, controlled burn, not reachable, unsafe and outside jurisdiction distinct outcomes. Extend grouping with officer-led merges and splits that record reasons and preserve earlier IDs and history. | A radio report before the first overpass and later alerts share one case. Officers can follow the milestones, get an overdue notice once per escalation, and merge, split or reopen with a reason. A late offline update preserves the actual or estimated time, and an existing starter-pack case can still finish on its original workflow. |
| 32 | D | Response forms and source feedback | Use `forms`, `form_versions`, `form_assignments`, `submissions`, `attachments` and `approvals` for intake, dispatch and arrival, flash and repeated updates, action taken and damage assessment. Capture source and location, threats, resources and help needed, and surveyed or estimated area, method, uncertainty and impacts. Link revised assessments to their provisional submissions and keep the evidence and approvals for each. Map whether fire was seen, land class, fire type and cause to the Forest Survey of India's approved choices. Keep the external alert reference, any attributable area and remarks, and record submission and acceptance. | An authorised reviewer can return a report for correction and approve a revised area while the provisional figures remain visible to authorised staff. Several alerts in one case can each produce the correct feedback, with acceptance recorded where the provider supplies it. |
| 33 | D | Referrals and preparedness | Extend the same form versions, submissions, attachment access and approvals with restricted offence and relief referrals linked to the case. Use references for enforcement evidence and beneficiary or payment records. Allow records without an alert for preparedness work, training and readiness, prescribed-burn authorisation and completion, and after-action findings with an owner for each action. Keep the optional patrol log. | Staff can follow a referral after case closure, and users without the required grants see only approved summaries. A planned burn can be linked to an alert and a preparedness action can be tracked to completion. |
| 34 | E | Situation return | Extend `situation_reports` and saved report snapshots with expected units, the local reporting cutoff, source and verification counts, incident and response totals, assistance, affected area by method, overdue work, remarks, approval and revision. Record a submitted nil return and a missing return separately. Keep snapshots for each reporting period and cumulative figures distinct. | A division's nil return shows zero and another division's missing return shows a reporting gap. The approved screen and PDF use the same saved figures, and a correction leaves the earlier return available. |
| 35 | F | State-approved aggregate export | Extend `exports`, `export_rows` and the audit trail with a versioned, authenticated CSV or JSON extract and a validation receipt. Include state and agreed unit codes, season, reporting window, time zone and cutoff, coverage expected and reported, boundary version, source, generation time, approving authority, schema version and revision with the earlier extract it supersedes. Include source and deduplicated detection counts, alert dispositions, new and active confirmed fires, control and closure totals, backlog and assistance, and response times with denominators and unknowns. Include approved hectares by land class and method, coverage, provisional or final status, and impact summaries where approved. Keep preparedness and grant returns for targets, work done, training and expenditure separate. Use one producing authority per geography and period, unique totals, labelled overlapping breakdowns and each state's own affected hectares for cross-border fires. | Validation distinguishes zero, not reported and incomplete. A correction gets a receipt and supersedes the earlier version without counting it again. Overlapping geography is counted once in totals, and detection, alert and confirmed incident counts can be checked independently. |
| 36 | G | National portal | Add a receiving workspace using `workspaces`, scoped `roles` and `role_assignments`, the dashboard and `audit_log`. Accept state-approved extracts and apply access by state and shared record. Show state totals separately from national satellite measures. Give the national forest ministry aggregate and scheme returns, the Forest Survey of India detection comparison and feedback, and disaster management authorities including NDMA access to authorised major incidents and assistance requests. Use a restricted channel for state-authorised updates with a stable incident reference, any FSI large-fire ID, status, severity, agreed location precision, spread or threats, aid requested or accepted, provisional impacts and the next update. Use a shared event ID to count a cross-border incident once. Publish approved aggregate views with generalised geography and small counts suppressed where needed. | A state correction updates the agreed aggregate once, comparison views show provenance and reporting coverage, and tests show that each role can see only the states and records it is granted. A public user sees only approved aggregates. |
| 37 | G | Synthetic operations demo | Extend `seed/generate.py`, the reference checks and demo role grants. Keep the fictional state with two circles, four divisions, eight ranges, 24 beats and the deliberate geometry defects. Add 16 sections with a branch that skips the level, a wildlife division, a core and buffer reserve and civil and committee coverage crossing response boundaries. Add a duty officer, circle reviewer, division delegate, range officer, section forester, beat guard and alternate, seasonal squad leader, community caller and read-only district liaison. | The replay covers a duty handover and cross-division aid, a manual or radio report before the overpass, repeated VIIRS and other source alerts, no fire found, a prescribed burn, an out-of-jurisdiction heat source, an inaccessible point, a boundary transfer and a cross-unit large fire. It also shows a flash update, a report returned for correction, later sync of an offline GPS point and photo, provisional and revised area, a restricted referral, nil and missing returns, and an approved aggregate-only extract. |

Wave A starts with the existing layer publishing and export slices. Wave B needs 29. Wave C needs 30 and builds on incident grouping, notifications and offline sync. Wave D needs 31 and the Phase 2 forms and approvals. Its slices can run side by side. Live FSI feedback in 32 also needs the confirmed FSI connection or exchange format from slice 28. Synthetic feedback and the rest of Phase 3 can proceed while that access is being agreed. Wave E needs 32 and the situation reports from 27. Wave F needs 33 and 34. Wave G needs 35 and its slices can run side by side. Each slice takes the next migration number after the highest on `main` when it needs one.

Before enabling these parts on live data, confirm the following with a pilot state and the relevant national agencies.

- **Jurisdiction and duty.** Have the state's GIS and forest protection teams approve coded units, boundary versions and their effective periods, civil and protected-area links, duty rosters, precedence and the authority for overrides, transfers and cross-unit area allocation. Compare assignments, alert and event counts, and approved historical area against an agreed sample from an existing state system on agency servers.
- **Response and forms.** Agree who logs each source, who can change status and request aid, which event starts each response clock, when it may pause and who receives escalations. Check sanitised blank forms, required fields, permitted values, signatures and cutoffs. Agree offline transcription, retry and conflict handling, timestamp corrections, acceptable location and photo evidence, methods for revising area and reconciling it with FSI, and the authorised referral routes and approvals.
- **Provider exchange.** Confirm with FSI and NRSC/Bhuvan the authorised alert and large-fire samples, identifiers, observation clocks, access routes, map and burn-product coverage and usage terms. Agree the FSI feedback choices, submission route and receipts with the state nodal officer and FSI.
- **State returns and national access.** Agree the signing authority, reporting definitions and coverage, correction and cross-border counting rules, and the acceptance checks with state nodal officers and national recipients. Confirm accepted returns and receipts for the national action plan on forest fires, the central fire prevention scheme and CAMPA, and who can grant emergency access or coordinate help. Use a written sharing agreement covering purpose, custodians, permitted reuse, geographic precision, retention and deletion, corrections, access logs and emergency grants. Review applicable Digital Personal Data Protection rules and geospatial guidelines, including sensitive attributes, with authorised officers. Authenticate state exporters and national consumers separately. Keep precise staff movements, caller contacts, photo metadata, sensitive wildlife locations, and witness, household, relief and enforcement records under state control.

#### Interface polish (planned)

A review of every screen, for each demo role, in both themes and at desktop and phone widths, found that the base is sound but the product does not yet feel finished. Navigation is spread across three levels of view switching, so people lose their place between map, alert, incident and report. Loading and failure states do not always say what happened or offer Retry. Focus handling and confirmations are inconsistent. The field app needs visible offline states. These slices fix that. Foundation slices come first, and the screen slices then adopt what they deliver. Each slice owns the files named, so slices in the same wave can run side by side.

Every screen slice checks its screen with synthetic data in both themes at 1440×900 and 390×844, by keyboard, with zero serious or critical automated accessibility violations in its loaded, empty and error states, plus manual checks of contrast, focus, target size and map use where automation cannot decide. Screens that show text also run with 200% text size and with long Hindi and Bengali labels.

| # | Wave | Slice | Delivers | Done when |
|---|---|---|---|---|
| U1 | 1 | Token roles and adapters | Primitive, semantic and component tokens in `docs/design-system/tokens.json`, a comfortable and a compact density, a stronger control boundary and focus ring, the web and Flutter generators and theme adapters, and a lint that rejects raw colours and primitive tokens in feature code | Both generators and the contrast-pair tests pass in both themes, including control boundaries and focus, and the lint rejects new raw colours and primitive references |
| U2 | 1 | Shared interaction primitives | Dialogs and confirmations with focus return, a side panel that docks on desktop and becomes a sheet on phones, a state region for loading, empty, forbidden, stale and error with Retry, status badges with icon and label, and field error messages and summaries in `apps/web/src/ui` | Overlays open and close by keyboard and return focus, the five data states announce only meaningful changes, and both themes pass their snapshots |
| U3 | 2 | Workspace components | Page header, breadcrumbs, filter bar, data table with sort and column controls, timeline and stat tile, with shared number, date and time formatting | The design guide shows both densities, table controls expose their meaning to screen readers, and formatting tests cover Indian number grouping, plurals, Indian Standard Time and long Indic labels |
| U4 | 1 | Role-aware shell | Stable destinations filtered by role (Monitor, Reports, Dashboard, Settings), view and filters in the address, a phone drawer, a command palette, and clear signed-out, unavailable and no-access pages | Each demo user sees only their destinations, refresh and Back restore the view and filters, and a user with no role is told how to get access |
| U5 | 2 | Map and layers | Layers and legend in one panel with toggles, the legend following visible layers and zoom, the same selection on map and list, separate blocks for detection, alert and incident, and partial-data recovery | Keyboard and pointer select the same detection, the legend follows toggles and zoom, and failed tiles leave the alert list usable with Retry |
| U6 | 3 | Alert queue and workflow | Place and alert ID first, urgency and next action in the first line, Previous and Next pages, sorting, and a workflow step form that keeps focus and shows each result | Paging, sorting and refresh keep scope and selection, and a keyboard user completes a step and returns to the alert |
| U7 | 2 | Incident triage | Incidents as their own list and detail with member alerts and a milestone timeline | A user opens an incident, shows one member alert on the map and returns to the same incident and row |
| U8 | 2 | Dashboard and time scope | Scope, period and last update beside every figure, figures that open the matching list, and stable chart series | A dashboard count opens the matching alerts, chart and table totals agree, and low-bandwidth mode keeps every value |
| U9 | 2 | Notifications | All and Unread, mark as read, and a full-height phone sheet | A keyboard user opens the inbox, marks an item read and follows alert and feed links, with Retry on failure |
| U10 | 2 | One read-only form renderer | A single renderer for the designer preview and for past submissions in the version they used | The preview explains conditions, and a past submission still shows correctly after its template changes |
| U11 | 3 | Field report entry and review | Full-size review with version, sender, alert and decision first, a confirmed approval, return with a reason, and errors tied to their fields | A beat guard fixes a validation error and submits, and a division officer approves once or returns with a reason |
| U12 | 3 | Form designer | An outline-first phone layout with separate Add and Properties sheets, and a proper publish confirmation | A keyboard user extends, reorders, previews and publishes a template, locked fields stay locked, and at phone width the outline comes first |
| U13 | 2 | Setup wizard | Current step and total on phones, a summary of blocking problems that links to each one, and resume | A fresh install completes every step at phone width with the current step and next action always visible |
| U14 | 2 | Layer catalog and review | A catalog of imported layers with version, check results and next action | A broken synthetic file shows how to fix it, and a corrected upload shows its preview and publication |
| U15 | 2 | GIS link and exports | Keys first with setup help folded away, export scope reviewed before the file is prepared, and export jobs that can be reopened | An export can be reopened after closing the dialog and shows ready, failed and expired, and its scope matches the reviewed filters |
| U16 | 2 | Situation report and print | Controls folded into a scope summary after a report is made, one PDF button with its state, and print symbols that work in greyscale | Screen, table and PDF agree for the same scope, and the printed map key reads in greyscale |
| U17 | 2 | Field app readability | Larger operational text, stronger control outlines, a map key with Close, and checks on a real Android phone | A real phone confirms 48 px targets, 200% text, screen reader order and readability in bright light |

Wave 1 starts together, with a small set of quick fixes beside it. U3 needs U2. Wave 2 needs U1, U2 and U4, and U3 for the screens that use tables, filters or timelines. Wave 3 needs U5 for U6 and U10 for U11 and U12. The field app's offline freshness and outbox screens are part of slice 26 and its follow-up.

The public agency demo runs on a separate stack with synthetic data. Merged in #125. Add a response header to prevent Cloudflare Web Analytics injection in the demo. Merged in #126. Clarify the demo privacy notice and show its automatic reset notice in the web app. Merged in #127.

### 15.2 Open FIMRA Fire Map

#### Phase 0. Decisions and foundations

| Slice | Delivers | Depends on |
|---|---|---|
| 0.1 | Record the two editions, owner decisions, publication policy and rights register in this plan. | Owner decisions |
| 0.2 | Fix NOAA VIIRS confidence and pixel sizes. Merged in #100. | |
| 0.3 | Make ingestion independent of workspaces. Insert and link detections over an India-wide area. Run workspace matching and alerts separately and check agency behaviour. Merged in #107. | 0.1 |
| 0.4 | Share Meteosat pixels and footprints across workspaces. Remove the workspace prefix from source keys and fix duplicates in overlapping workspaces. Merged in #110. | 0.3 |
| 0.5 | Run the public profile without a sign-in provider or workspace routes. Allow cross-origin reads of published files. Merged in #109. | 0.3 |
| 0.6 | Build and version reference data outside the repository. Include server-only boundaries, Local Government Directory codes, WorldCover fractions, coastline and basemap data. Merged in #111. Publish India-wide Copernicus relief and WorldCover tile archives for the Fire Map. | 0.1 |
| 0.7 | Deploy the separate public stack and serve its published files from [data.fimra.cloud](https://data.fimra.cloud/published/latest.json). Merged in #120. The public data origin is live. | 0.5 |

#### Design track

| Slice | Delivers |
|---|---|
| D1 | Set the visual direction for the public pages and shared design system. |
| D2 | Extend the shared tokens and apply them to the site, agency app, map styles and charts. Merged in #103. |
| D3 | Build the public components and document them at `/design`. Merged in #104. |
| D4 | Create illustrations and 3D motion with still and reduced-motion fallbacks. Merged in #105. |
| D5 | Align agency app components with the shared design system. Merged in #108. |

#### Phase 1. Beta satellite hotspots

| Slice | Delivers | Depends on |
|---|---|---|
| 1.0 | Restructure `apps/site` around the two editions. Add the routes in section 4.5 and use the shared packages. Merged in #106. | 0.1, D1, D2 |
| 1.1 | Backfill India from the FIRMS standard-processing archive in a background job. Merged in #113. | 0.3 |
| 1.2 | Store footprints and tree-cover shares. Merged in #114. The enrichment job uses the backfill to calibrate tree cover and identify fixed-heat candidates. The public stack uses an active versioned threshold and has 1,884 fixed-heat candidates. | 0.2, 0.6, 1.1 |
| 1.3 | Publish versioned snapshots, source freshness, CSV and GeoParquet downloads and change files. Include rights and credits for each dataset. Merged in #116. Package source credits with Fire Map downloads. Merged in #127. | 0.5, 1.2 |
| 1.4 | Build the map and accessible list from published files. Include detection and source details, freshness and the non-official notice. Merged in #117. Assign state and district using private Survey of India boundaries and publish the names and Local Government Directory (LGD) codes without the boundary geometry. Merged in #129. | 0.6, 1.0, 1.3, D3 |
| 1.5 | Prepare launch with a data-only origin, a Pages configuration switch, CDN and rate-limit settings, backup and restore checks, health checks, a cold-cache load replay and automated accessibility checks. Add the privacy notice and terms of use. Merged in #120. Restore backups into a clean database in the restore test. Merged in #122. Name the site operator and specify governing law and jurisdiction. Merged in #126. Document privacy request retention. Merged in #128. The public site's live map is on. | 0.7, 1.4 |

#### Phase 2. Fire events

| Slice | Delivers | Depends on |
|---|---|---|
| 2.0 | Calibrate event grouping on the backfill. Check for unrelated fires joined in chains and publish the settings on the methods page. | 1.1, 1.2 |
| 2.1 | Predict overpasses by location and choose a source of clear-sky evidence. | |
| 2.2 | Cluster each pass and link clusters across sensors. Lead with VIIRS and allow coarse pixels to join only on a unique match. | 2.0 |
| 2.3 | Add authoritative event IDs, merge and supersession records, status from the pass model and revisions for late data. Validate before publishing. | 2.1, 2.2 |
| 2.4 | Show event outlines from VIIRS footprints, apparent progression where evidence supports it and fire radiative power separately by sensor. Add Meteosat for large-fire monitoring. | 0.4, 2.3 |
| 2.5 | Publish a pull change feed with merge records and Atom/RSS. Add a bounded OGC API with fixed query buckets and caps. | 2.3 |

#### Phase 3. Agency integration

| Slice | Delivers |
|---|---|
| 3.1 | Read public observations and event revisions using original source keys. Store public event IDs as external references. Fall back to direct FIRMS and NODD polling when the feed is stale or unreachable. Reconcile both arrival orders. |
| 3.2 | Suggest links from shared observations or overlap in place and time. Supervising officers confirm or reject suggestions with an audit entry. Show and filter links in the agency incident view. Carry decisions to public event successors. |
| 3.3 | Support optional agency-approved sharing through existing agency exchanges. Use `source_feedback` for outcomes. Signing state extracts for aggregates is follow-up work. |

#### Phase 4. Imagery

| Slice | Delivers |
|---|---|
| 4.1 | Show true-colour GIBS snapshots for events above the size threshold. |
| 4.2 | Read Sentinel-2 pictures from before, during and after a large fire from a cloud-optimised mirror. Prefer scenes without cloud and haze. Say beside them that they cannot prove what burned. Keep evidence as described in section 5.8. |

#### Phase 5. Notices and prevention

| Slice | Delivers |
|---|---|
| 5.1 | Publish area notices through ntfy and Atom/RSS after legal review. |
| 5.2 | Use validated NOAA VIIRS Enterprise Cloud Mask evidence to split expected pass counts by sky condition. Merged in #160. |
| 5.3 | Publish detection recurrence from the loaded VIIRS archive by equal-area grid cell and district. Report the satellite mix for each calendar year. |
| 5.4 | Pilot a three-day fire weather outlook from CPC with a swappable source, grid tiles and regional summaries. Keep publication off pending wording review. Confirm GWIS live-layer rights and model run metadata before switching. |
| 5.5 | Publish opt-in weekly and seasonal fire briefs with matched archive comparisons. List districts and recurrence cells with repeated detections in qualifying past seasons. |
