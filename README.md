<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design-system/logo/lockup-dark.svg">
  <img src="docs/design-system/logo/lockup-light.svg" alt="Open FIMRA" width="249" height="48">
</picture>

# Open FIMRA

**Fire Information for Monitoring, Reporting and Analysis**

Open FIMRA is an open-source platform for fire monitoring in India. One codebase supports two editions.

- **Open FIMRA Fire Map** is the planned public service, hosted by the project. It will provide read-only satellite detection, monitoring and prevention intelligence without login.
- **Agency edition** is the existing system for field reporting, fire monitoring and geospatial analysis. National and state agencies run it on their own servers and keep their internal data there. They can poll satellite sources directly and will be able to use the Open FIMRA Fire Map feed.

> **Agency edition status — early development. Not ready for real use.** A working skeleton runs end to end on synthetic data: sign-in, a map of a made-up demo state, NASA FIRMS ingestion, matching of each detection to forest and beat, and a fire map with alert queues and a control-room dashboard filtered by each user's grants. State administrators can import, review and publish layers. Publishing re-matches recent detections while keeping past alert routing and workflow history. Users can export what they may see to GeoPackage, Shapefile, KML, GeoJSON, FlatGeobuf, CSV or Excel. Responsible officers receive in-app notifications, with optional email. A first-run wizard takes a fresh install to a working alert map: hierarchy, layers, an encrypted NASA FIRMS key and officer invitations. See [CONTRIBUTING.md](CONTRIBUTING.md) to run it.

## What the agency edition will do

- Collect satellite fire detections automatically, with NASA FIRMS as the default source and connectors for FSI, Bhuvan/NRSC and file uploads.
- Keep only the detections that fall inside the forest layers a department uploads, and attach the department's own hierarchy (for example Circle → Division → Range → Beat) to each one.
- Send each alert to the responsible field staff, who report back through forms the department designs itself, including offline from a phone.
- Show dashboards and maps from beat level to national level.
- Export to GeoPackage, Shapefile, KML and other GIS formats, and offer a live link for QGIS and ArcGIS.
- Analyse fires against other layers such as forest type, roads, settlements, terrain and weather.

## Read the plan

The full plan is in [PLAN.md](PLAN.md): modules, tech stack, deployment, roadmap and risks.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to start the development stack and the rules for changes, including the rule that all demo data is synthetic.

## Public Fire Map operation

See the [fire briefs runbook](services/geo-worker/README.md#fire-briefs) for
the publisher and site switches, archive coverage rules, and rollout checks.

See the [fire weather outlook runbook](services/geo-worker/README.md#fire-weather-outlook)
for publication flags, freshness and source switching.

Ground outcomes are opt-in. Agency administrators can enable and withdraw
sharing in the agency edition. The Fire Map operator controls which
installations appear on public dossiers. See the
[agency sharing guide](services/api/README.md#share-ground-outcomes-with-the-public-fire-map)
and [publisher registration guide](services/geo-worker/README.md#publish-agency-ground-outcomes).

## Tech stack

| Layer | Choice |
|---|---|
| Database | PostgreSQL with PostGIS |
| Core API | Go |
| Geo worker | Python with GDAL, only for layer import, export and analysis |
| Web app | Angular, Tailwind CSS, Spartan UI |
| Maps and charts | MapLibre GL JS, deck.gl, Apache ECharts |
| Mobile app | Flutter |
| Identity | Keycloak |
| Packaging | Docker Compose |

Details and reasons are in [PLAN.md, section 4.2](PLAN.md#42-tech-stack). The design system is in [docs/design-system](docs/design-system).

## Independence

Open FIMRA is an independent open-source project. It is not an official system of the Government of India or of any state government, and it is not affiliated with or endorsed by any government department, the Forest Survey of India, the National Remote Sensing Centre, NASA, NOAA, ESA, the European Union or EUMETSAT.

See the [NOAA connector and source terms](packages/connectors/README.md#noaa-viirs-i-band-enterprise-fire) and the [pass sky method and validation gate](services/geo-worker/README.md#pass-sky-evidence).

This repository must never contain real forest boundaries, staff details or field reports. Demo data is synthetic.

## Licence

[GNU Affero General Public License, version 3](LICENSE).

You may use and change Open FIMRA freely. If you run a changed version for users over a network, you must offer those users the source of your version. Changed versions must keep the attribution described in the [NOTICE](NOTICE) file and be marked as changed.
