# Fire Map reference data

The pipeline builds versioned reference data for the public Fire Map outside Git.
It runs in the geo-worker image and needs Docker and GNU Make (`gmake` on macOS
when the system Make is older). The build downloads public sources anonymously.
No database or sign-in service is needed for the public assets and tree-cover raster.

```sh
make reference-image
make reference-test
make reference-build REF_VERSION=india-v1
make reference-verify
```

Set `FIMRA_REFERENCE_ROOT` to change the default `~/fimra-data/reference`.
Set `FIMRA_INGEST_BOUNDS` to the public ingestion box in WGS 84
`west,south,east,north` order. The default, `66,5,100,39`, includes broad regional
coverage around India. An existing geo-worker image can be used by setting
`REFERENCE_IMAGE` to its tag.

Each build verifies a staged directory before renaming it to
`<root>/<version>/` and atomically replacing `<root>/current` with the version
name. Use a fresh version for each rebuild. Readers should resolve `current`
once per batch and keep that version for the batch. To check a historical build,
use `make reference-verify REF_VERSION=<version>`. The manifest records coverage,
source URLs, retrieval dates, terms and attribution, SHA-256 checksums and sizes
for inputs and outputs, processing steps, and tool versions. The manifest has
no self-checksum.

The container is capped at two CPUs and 2 GiB RAM. GDAL uses one thread and a
128 MiB cache. The builder streams compressed WorldCover COGs and aggregates in
strips. The whole intersecting source tile is read from a temporary compressed
file to capture its SHA-256 without issuing repeated range requests for a dense
scan. It prefetches at most two tiles while aggregating the current tile, then
deletes each processed tile. NOAA's compressed
elevation input is also temporary. Under the default coverage the uncompressed
fraction grid is about 1.55 GiB, storage is compressed, and the largest single
temporary download is 478 MB. Successful and failed builds clean up their staging
directories during normal process exit. After a forced kill, remove the abandoned
hidden staging directory before retrying.

## Tree cover for footprint enrichment

Use the display label **Tree cover (ESA WorldCover 2021)**. The COG at
`analysis/tree-cover.tif` uses the native WGS 84 grid aggregated in 10 × 10
blocks. Each valid cell is the exact count of class 10 source pixels, expressed
as a percentage. The cells are about 93 m north–south and 72–92 m east–west
over the default box. NoData 255 flags missing source pixels or unlisted source
tiles. A value of zero indicates observed land cover with zero tree pixels.

The geo worker opens the raster once per run and calls
`footprint_raster.tree_cover_share(dataset, footprint)` with a valid Shapely Polygon
or MultiPolygon in longitude/latitude order (EPSG:4326). The function reads only
the footprint's bounding window, intersects its cells with the footprint, and
weights intersection areas by the cosine of each cell's latitude. It returns a
number from 0 to 100, or `None` if the footprint extends beyond available
coverage. Store the build version with the derived share. Derive the threshold
from the fire backfill.

`analysis/tree-cover-accuracy.json` contains the comparison against direct
overlap with the native class raster. Both grids are measured with the same
area weighting. A seeded sample draws up to three covered cell centers and up
to three mixed centers (5–95% tree cover) per downloaded tile, away from tile
edges. Each gets a rotated 375 m and 1 km square. Footprints with missing
coverage are omitted. The report gives the number of samples, mean, 95th
percentile, and maximum absolute differences in percentage points. These
nominal square sizes sample aggregation error. The `india-v1` comparison
included 1,403 footprints. Errors below are absolute, in percentage points.

| Sample | Footprint | Count | Mean | 95th percentile | Maximum |
| --- | ---: | ---: | ---: | ---: | ---: |
| Covered cell centers | 375 m | 354 | 0.23 | 1.27 | 3.79 |
| Covered cell centers | 1 km | 353 | 0.07 | 0.31 | 0.79 |
| Mixed cell centers | 375 m | 348 | 0.80 | 2.56 | 4.62 |
| Mixed cell centers | 1 km | 348 | 0.15 | 0.43 | 0.95 |

Backfill calibration should use the actual sensor polygons and evaluate
classification near the selected threshold. The coarse product averages edges within cells. An aligned 5 × 5
grid would reduce that error, at four times the raster cell count, with exact counts still representable in whole percentage points. The 10 m
grid remains the reference if calibration needs more detail.

## Private footprint context

The context build uses the relief inventory in
`<root>/terrain/india-v1/manifest.json`. The original manifest records the bucket,
bounds and count. The builder reconstructs that inventory from the bucket's
`tileList.txt` and verifies the count of 915 tiles. Copy the original relief
manifest into that path if building on a different host.

```sh
make reference-image
REFERENCE_IMAGE=open-fimra-reference-tools FIMRA_REFERENCE_ROOT="$FIMRA_REFERENCE_DIR" \
  CONTEXT_VERSION=india-context-v1 TERRAIN_VERSION=india-v1 \
  bash tools/reference-data/run.sh context
```

Set `FIMRA_REFERENCE_DIR` in the command shell to the same absolute reference
root mounted by the public enrichment service. On the Mac, it can be
`$HOME/fimra-data/reference`. The build creates
`context/india-context-v1/{terrain.tif,worldcover.tif,manifest.json}` under
that root. The source DEM cache is under `context-inputs/copernicus-glo90`.
Use a new version to rebuild, and keep the manifest with the rasters. For a
small build, pass `--bounds west,south,east,north` and use a separate version.

Allow 24 GiB of free disk for the first full build including the source
cache, final rasters and temporary files. The container is capped at 2 GiB
RAM and GDAL uses one thread. Allow 2–3 hours for the first full build on
the Mac, including downloads from the public buckets. The WorldCover input accounts
for roughly 8.4 GB of downloads, and the DEM adds about 4 GB. The build
records elapsed time and output sizes.

Both GeoTIFFs use tiled compression in EPSG:6933. The 90 m DEM is a surface
model, referenced to the EGM2008 geoid. The builder mosaics the source
tiles before resampling, then uses a one-cell halo and the Horn 3 × 3
operator with local ground distances. Voids stay unknown, including
derivatives whose neighborhoods touch a void. Slopes under 0.5° count
as flat and contribute no direction to the circular mean. The 100 m land-cover
reference counts every ESA WorldCover 2021 class in native 10 × 10 blocks
and resamples the fractions by area. Unclassified native pixels and
unlisted source tiles contribute to the unmapped fraction.

Copernicus GLO-90 derivatives carry the WorldDEM-90 credit and liability
notice in the manifest. WorldCover derivatives credit the ESA WorldCover
project under CC BY 4.0, with the Copernicus Sentinel modification notice.
When using this data in a dossier, describe the terrain beneath the
observations and the 2021 classified surface. The tree-cover class may
include plantations and orchards. The reference cannot establish a fire
path or legal forest status. [Copernicus DEM terms](https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf#page=19) · [ESA WorldCover terms](https://esa-worldcover.org/en/data-access)

### Activate on the public data host

Set `FIMRA_CONTEXT_REFERENCE_VERSION=india-context-v1` and optionally
`FIMRA_CONTEXT_RATE=250` in the existing `PUBLIC_ENV` file. Use the
existing reference root with the tree-cover build and its pointer.

```sh
public() {
  docker compose -p "${PUBLIC_PROJECT:-open-fimra-public}" --env-file "$PUBLIC_ENV" \
    -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
    --profile enrichment "$@"
}
public run --rm --build public-migrate
public exec -T public-db psql -v ON_ERROR_STOP=1 -U fimra_public -d fimra_public \
  < deploy/compose/public/admin-runtime-grants.sql
public up -d --no-deps --build public-enrichment
public run --rm --no-deps public-enrichment \
  python detection_enrichment.py --batch-size 500 context
```

Migration `00058` adds `detection_footprint_context`, keyed by detection
ID, observation time and reference version. The watch service processes
newly ready VIIRS, MODIS and SLSTR footprints. The archive command can
run alongside it and with the publisher. At 250 writes per second,
7 million footprints take at least 7 hours 47 minutes. Allow 8–20 hours
depending on raster locality and host I/O, plus 4–6 GiB for database
growth and headroom for WAL under the host's retention policy. An
interrupted run can be restarted with the same command. It skips stored
results and avoids resampling them. Pass `--max-rows 10000` after
`context` to measure a shorter first run.

Terrain means are area-weighted over valid cells. Coverage fields and
WorldCover class shares are fractions from zero to one. The class shares
include `unmapped`, which also covers the footprint outside the raster.
The worker stores the minimum planar distance in metres from the footprint
to an active, confirmed 500 m fixed-heat review cell, and records the
detector version and catalogue digest used for that calculation. After further reviews, rerun
the archive command with `context --refresh-fixed-heat` to refresh those
distances using the current catalogue. Proximity describes the reference
setting around a hotspot.

### Settlement distance bands

Build the next context version from the existing India footprint reference.
The builder hard-links the immutable terrain and WorldCover rasters on the
same filesystem and checks them against the original manifest. It writes a
separate manifest and keeps the original version available.

```sh
make reference-image
REFERENCE_IMAGE=open-fimra-reference-tools FIMRA_REFERENCE_ROOT="$FIMRA_REFERENCE_DIR" \
  CONTEXT_VERSION=india-context-v2 bash tools/reference-data/run.sh context \
  --base-context-version india-context-v1 --with-settlements
```

Allow 5 GiB of free scratch space beyond the existing reference. The 1.9 GiB
source archive and its 1.8 GiB source TIFF coexist briefly during extraction.
The new 2-bit mask is about 310 MiB before compression for the full
India envelope. The manifest records the actual compressed size and checksums.

The mask uses JRC GHS-BUILT-S R2023A, epoch 2020, 100 m. Built-up surface can
represent smaller built-up patches than the 1 km GHS-SMOD population-based
classification. The 2020 epoch precedes the product's projections. A cell
qualifies at 100 m² of built-up surface, about one percent of a 100 m cell.
That building-scale threshold filters out trace estimates. It is an Open FIMRA
rule for mapped built-up land and can include non-residential buildings.
[JRC product and citation](https://doi.org/10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA)

The builder clips to the existing India envelope and regrids to the context
grid using the maximum source value. This preserves small patches and
approximates their edges at the new grid resolution. The worker measures
from each footprint to the edge of the nearest qualifying cell, with a local
ground-scale correction. The publisher uses the lowest band across the
event's canonical VIIRS footprints. The bands are under 1 km, 1 to under
2 km, 2 to under 5 km, 5 to under 10 km, and 10 km or more. Kilometre-wide
bands allow for the grid and the size of the VIIRS footprints. Missing
footprints, raster gaps, or a search window that extends beyond the raster
suppress the band if they prevent assigning the event's lowest band.
Persistent heat dossiers retain their existing context.
[GHSL methods and validation](https://doi.org/10.1080/17538947.2024.2390454)

On the public data host, use the `public` helper above. Run `public run --rm
--build public-migrate` for migration `00073`, then apply
`deploy/compose/public/admin-runtime-grants.sql` as shown above. Set
`FIMRA_CONTEXT_REFERENCE_VERSION=india-context-v2` and
`FIMRA_FIRE_SETTLEMENT_BANDS=0` in `PUBLIC_ENV`. Rebuild the enrichment
service and backfill the new version.

```sh
public up -d --no-deps --build public-enrichment
public run --rm --no-deps public-enrichment \
  python detection_enrichment.py --batch-size 500 context
```

Once the backfill finishes and the D4 wording is cleared for publication, set
`FIMRA_FIRE_SETTLEMENT_BANDS=1` on the event publisher and run
`public up -d --no-deps --build public-publisher`. The next snapshot can
include the bands and JRC credits. Use `0` and recreate the publisher to
remove the bands from subsequent snapshots.

## Public basemap for the site

Serve only the assets from `public/` for a pinned build. The five GeoJSON
files provide land, coastline, rivers, lakes, and physical labels. The label
points include named landforms and water bodies. The files hold no political
lines. The section on boundary pictures below covers those. Add `hillshade.png` as a MapLibre image source using
`coordinates` from `hillshade.json` in upper-left, upper-right, lower-right,
lower-left order. The hillshade is on a 2 km Web Mercator grid. Output sizes
are recorded per file in the manifest.

| Source | Terms | Display credit |
| --- | --- | --- |
| [ESA WorldCover 2021 v200 Map](https://esa-worldcover.org/en/data-access), [anonymous AWS bucket](https://registry.opendata.aws/esa-worldcover/) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | © ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium. Identify the transformation as tree-cover aggregation by Open FIMRA. |
| [Natural Earth 1:10 million physical vectors](https://www.naturalearthdata.com/downloads/10m-physical-vectors/) | [Public domain](https://www.naturalearthdata.com/about/terms-of-use/) | Made with Natural Earth. |
| [NOAA NCEI ETOPO 2022 v1](https://doi.org/10.25921/fd45-gt74), 60 arc-second bedrock elevations | [CC0 1.0](https://www.ncei.noaa.gov/metadata/geoportal/rest/metadata/item/gov.noaa.ngdc.mgg.dem%3Aetopo_2022/html) | NOAA National Centers for Environmental Information, ETOPO 2022. Hillshade by Open FIMRA. |

Verification checks the exact asset inventory, SHA-256 digests, CRS,
extents, geometry types and property allowlists, and raster value ranges.
The public vectors are compiled exclusively from the listed Natural Earth
physical sources. The separate administrative loader has no path to the
public output directory.

## Boundary pictures for the Fire Map

`boundaries.py` draws the loaded Survey of India states and districts as WebP
picture tiles, and `canopy.py` adds ESA WorldCover tree cover inside India. The
archives hold pixels, never shapes. Run both on a private host outside Git.
Export the units from the public database as its owner.

```sh
out="$HOME/fimra-data/reference/boundaries"
mkdir -p "$out/work"
public exec -T public-db psql -U fimra_public -d fimra_public -c "COPY (
  SELECT level, lgd_code, name, coalesce(state_lgd_code, lgd_code), source_version, encode(ST_AsBinary(geom), 'hex')
  FROM ref_admin.units) TO STDOUT WITH (FORMAT csv, HEADER)" > "$out/work/units.csv"
```

`--land` takes the world land polygons without borders. Use the land features of
the site's `physical.json`. The tools run in the terrain image.

```sh
make terrain-image
run() { docker run --rm --network none -v "$PWD/tools/reference-data:/tool:ro" -v "$out:/out" \
  -v "$HOME/fimra-data/reference/india-v1/analysis:/raster:ro" --entrypoint python open-fimra-terrain-tools "$@"; }
run /tool/boundaries.py --units /out/work/units.csv --land /out/work/land.geojson --output /out --version india-map-v1
run /tool/canopy.py --raster /raster/tree-cover.tif --boundaries /out/india-map-v1
run /tool/boundaries_publish.py /out/india-map-v1 <mounted publish root>
```

The last command copies the archives to `v/basemap-<version>/` and switches
`basemap/india/latest.json`. Published archives never change, so a new build needs a
new version. Credit "Boundaries: Survey of India" wherever the pictures show. Delete
the exported units afterwards. `make boundaries-test` checks the tools on made-up places.

## Public hospitals for fire pages

`hospitals.py` makes the list behind "Public hospitals nearby". The input is the
[NIN health facility register](https://www.data.gov.in/resource/nin-health-faclities-geo-code-and-additional-parameters-updated-till-last-month)
of the Ministry of Health and Family Welfare, under the
[Government Open Data License - India](https://www.data.gov.in/Godl). The tool reads it as Parquet, with the columns
`health_facility_name`, `facility_type`, `taluka_name`, `district_name`, `state_name`, `xmin` and `ymin`.

Many positions in the register are wrong. The tool keeps a hospital only when its position is inside its state and
within about 11 km of its district. It drops rounded positions, positions that many records share, and hospitals for
one speciality. A state with fewer than two hospitals for each district is left out, because the nearest one listed
would often not be the nearest one. The register has no reliable telephone numbers, so the list has none.

Use the units export of the section above. Keep the register and the build outside Git.

```sh
run() { docker run --rm --network none -v "$PWD/tools/reference-data:/tool:ro" -v "$out:/out" \
  --entrypoint python open-fimra-reference-tools /tool/hospitals.py "$@"; }
run build --facilities /out/work/register.parquet --units /out/work/units.csv --updated 2025 --output /out/nin-2025-v1
run publish /out/nin-2025-v1 <mounted publish root>
```

The last command copies the list to `v/hospitals-<version>/` and switches `hospitals/latest.json`. A new build needs a
new version. Fire pages hide the section when the pointer is missing, so removing it turns the section off.
`make hospitals-test` checks the tool on made-up places.

## Private forest names for fire pages

`forest_units.py` joins the forest beats and the recorded forest areas of the Forest Survey of India (FSI) into one
indexed FlatGeobuf file. The publisher then names the beat, range and division at the position of each fire.

**FSI has not given permission to put these layers on the internet.** This part is off, and no public host may turn it
on until FSI agrees in writing. The project never publishes the boundaries themselves.

```sh
docker run --rm --network none -v "$PWD/tools/reference-data:/tool:ro" -v "$private:/data" --entrypoint python \
  open-fimra-reference-tools /tool/forest_units.py --beats /data/beats.parquet --recorded /data/recorded.parquet \
  --output /data/forest-units.fgb
```

To use it on a private stack, mount the file read-only into `public-publisher` with a Compose override and set
`FIMRA_FOREST_UNITS` to its path in the container. The snapshot then has `forest_units`, and fire pages show the names.
Without the setting, the snapshot has no forest names and the pages show no empty part. `make hospitals-test` also
tests this tool.

### A grid that only chooses hotspots

`recorded_forest.py` draws the recorded forest areas of that file on the tree-cover grid. The worker uses the grid to
count hotspots on recorded forest with few trees. Mines and works can stand on recorded forest, so the tool leaves out
the places in the publisher's `steady-heat.json`, which are hot all year. Build a new version when that list changes a
lot. No boundary, name or mark leaves the host. The areas have gaps, so
the rule adds to the tree-cover rule and never replaces it.

```sh
docker run --rm --network none --memory 3g -v "$PWD/tools/reference-data:/tool:ro" -v "$private:/data" \
  -v "$FIMRA_REFERENCE_ROOT/$REF_VERSION/analysis:/like:ro" --entrypoint python open-fimra-reference-tools \
  /tool/recorded_forest.py --units /data/forest-units.fgb --like /like/tree-cover.tif \
  --steady /data/steady-heat.json --output /data/recorded-forest-v1.tif
```

The [worker guide](../../services/geo-worker/README.md#recorded-forest) shows how to turn it on and mark past hotspots.

## Private administrative reference for the public stack

The deployment owner must supply the following files on a private host outside
all Git worktrees. Load them only into the separate public installation's
server database. Development uses synthetic inputs.

1. From the [Survey of India Online Maps catalog](https://onlinemaps.surveyofindia.gov.in/Digital_Product_Show.aspx/Home.aspx),
   download **Administrative Boundary Database, Entire country Upto Distt. level
   with HQ**, product **OVSF/1M/7**, when available. **Administrative Boundary
   Database, Entire country Upto Taluk level with HQ**, product **OVSF/1M/6**,
   is also accepted. Both are nationwide 1:1,000,000 shapefile products.
   For the taluk-level product use only `STATE_BOUNDARY.shp` and
   `DISTRICT_BOUNDARY.shp`. The [portal guide](https://onlinemaps.surveyofindia.gov.in/User_Manual/User_Guide_online_maps_portal.pdf)
   describes sign-in and download. Extract the state/UT and district polygon
   shapefiles with their `.shp`, `.shx`, `.dbf`, `.prj`, and `.cpg` files
   where provided. Record the release, retrieval date, and stable ID field
   in each shapefile. Keep the original archive and its terms privately.
   The [cart terms](https://onlinemaps.surveyofindia.gov.in/addtocart.aspx)
   require Survey of India attribution, compliance with the geospatial
   guidelines (2021) and National Geospatial Policy (2022), and restrict sharing with foreign
   individuals and entities except as permitted by law. Use the geometry
   for server-side point assignment and the boundary pictures below. Keep the
   shapes out of snapshots, browser assets, and development and shared databases.
2. At [LGD → Download Directory](https://lgdirectory.gov.in/downloadDirectory.do),
   select **Download Directory (one entity at a time)**. Generate **All States of
   India** and **All Districts of India** as XLS reports, completing the CAPTCHA
   for each. Keep copies of both exports and their terms. Prepare a UTF-8 CSV
   with header `level,lgd_code,name,state_lgd_code`. Use the English LGD name,
   the active state/UT or district LGD code, and the parent state's LGD code for
   each district. Leave the parent empty for state/UT rows. Use `state` and
   `district` in the first column. Publish names and codes with credit to
   **Local Government Directory, Ministry of Panchayati Raj, Government of India**.
   The Copyright Policy in the [LGD home page footer](https://lgdirectory.gov.in/)
   allows accurate reproduction with prominent attribution and excludes
   third-party content from that permission. Include exactly the LGD units
   mapped by the reviewed crosswalk. Omit current districts with no polygon.
3. Provide a reviewed UTF-8 crosswalk with header
   `level,source_id,lgd_code`. Reference the stable source ID from each
   shapefile and the matching LGD code. With `@fid`, use the OGR feature ID
   from that exact shapefile, which can change if features are rewritten or
   reordered. The taluk-level district layer can repeat `OBJECTID`, and
   `DIST_LGD` contains Census 2011 codes for older districts. Use the reviewed
   crosswalk as the only source of LGD codes. Use one feature per mapped
   state/UT or district, with multipart geometry when appropriate. Reconcile
   naming, boundary vintages and reorganisations before loading.
4. List polygons to skip, including disputed areas and polygons without a
   current LGD unit, in an optional UTF-8 CSV with header `level,source_id,reason`.
   Use the same IDs as the crosswalk and give a reason for each exclusion.
   Every feature must appear exactly once across the crosswalk and exclusions.
   The loader rejects duplicate, missing and unmatched IDs or codes.

The loader uses a transaction and keeps each imported version and its source
manifest in `ref_admin`. The manifest records checksums for the exact
shapefile components, LGD CSV, crosswalk and exclusions file. It also
records the ID fields and exclusion counts by level and reason. Keep the
original exports and archives alongside those inputs for audit.

### Load and activate on the public stack

Use the public production Compose project and its private env file.
The loader runs as the private schema owner in the `fimra_public` database
on `public-db`. On the stock public deployment use the `fimra_public`
database owner. Export its connection URL as
`FIMRA_REFERENCE_DATABASE_URL` from the deployment's secret environment.
Set `PRIVATE_REFERENCE_INPUTS` to the directory with the shapefile
components and the three prepared CSVs. Set `ADMIN_VERSION` to a unique
release ID safe to include in public metadata. Set `SOI_RETRIEVED` and
`LGD_RETRIEVED` to the respective retrieval dates in ISO `YYYY-MM-DD`.

Run the following from the repository root on the public data host with
`PUBLIC_ENV` pointing to the existing env file.

```sh
public() {
  docker compose -p "${PUBLIC_PROJECT:-open-fimra-public}" --env-file "$PUBLIC_ENV" \
    -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
    --profile enrichment --profile publishing "$@"
}
public stop public-enrichment public-publisher
public run --rm --build public-migrate
make reference-image
PRIVATE_DB_NETWORK="${PUBLIC_PROJECT:-open-fimra-public}-ingest"
```

The API keeps serving the last complete snapshot during setup. Run the
loader with the exact input file names, adjusting them if needed.

```sh
docker run --rm --network "$PRIVATE_DB_NETWORK" \
  --env FIMRA_REFERENCE_DATABASE_URL \
  --volume "$PWD/tools/reference-data:/tool:ro" \
  --volume "$PRIVATE_REFERENCE_INPUTS:/inputs:ro" \
  --entrypoint python open-fimra-reference-tools /tool/admin.py \
  --source-version "$ADMIN_VERSION" \
  --states /inputs/STATE_BOUNDARY.shp --districts /inputs/DISTRICT_BOUNDARY.shp \
  --state-id-field @fid --district-id-field @fid \
  --lgd /inputs/lgd.csv --crosswalk /inputs/crosswalk.csv --excluded /inputs/excluded.csv \
  --soi-retrieved "$SOI_RETRIEVED" --lgd-retrieved "$LGD_RETRIEVED"
```

On the first setup create two login roles. In an interactive owner session
(`public exec public-db psql -U fimra_public -d fimra_public`), set a
different password for each with `\password`.

```sql
CREATE ROLE fimra_public_enrichment LOGIN;
CREATE ROLE fimra_public_publisher LOGIN;
\password fimra_public_enrichment
\password fimra_public_publisher
```

Apply the grants as the database owner.

```sh
public exec -T public-db psql -v ON_ERROR_STOP=1 -U fimra_public -d fimra_public \
  < deploy/compose/public/admin-runtime-grants.sql
```

Set these in `PUBLIC_ENV`. Use URL-encoded passwords in the database URLs.

```dotenv
FIMRA_ADMIN_SOURCE_VERSION=<the same value as ADMIN_VERSION>
FIMRA_PUBLIC_ENRICHMENT_DATABASE_URL=postgres://fimra_public_enrichment:<password>@public-db:5432/fimra_public?sslmode=disable
FIMRA_PUBLIC_PUBLISHER_DATABASE_URL=postgres://fimra_public_publisher:<password>@public-db:5432/fimra_public?sslmode=disable
```

Build the worker images, prefill assignments, then recreate both services.

```sh
public build public-enrichment public-publisher
public run --rm --no-deps public-enrichment python detection_enrichment.py admin
public up -d --no-deps public-enrichment public-publisher
```

Enrichment reads the assignment function and writes names and codes to the
cache. The publisher reads the cache and can check that the version exists.
Its directory grant covers the level, name, LGD codes and source version of
each unit in `ref_admin.units`. Polygon columns, subdivided shapes and
private manifests remain restricted. An outside point returns no assignment.
A state without a covering district has empty district fields.
At shared edges an interior match takes precedence, then the lowest LGD code.
Districts are looked up only within the chosen state. Clear the version pin
to publish empty administrative fields again.

To exercise the loader with synthetic inputs, set up an owned shared-stack
worktree as described in [CONTRIBUTING.md](../../CONTRIBUTING.md), then run
`make worktree-db`, `make reference-admin-test`, and `make worktree-db-drop`.
