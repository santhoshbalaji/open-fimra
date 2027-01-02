# Geo worker

The worker imports layers, writes file exports, converts forms to and from
XLSForm and draws situation reports as PDF files. It reads GeoPackage, zipped
Shapefile, GeoJSON, KML and KMZ, and saves draft layers and review items. It
writes exports in eight formats from rows the core API has already chosen. GDAL reads the files and transforms their
coordinates. Shapely repairs geometry and checks how the shapes fit together.
The container supplies GDAL and the Python lock file pins the other libraries.
The image also holds `formcheck`, the form validator built from
[packages/form-schema](../../packages/form-schema/README.md).

## Run and test

From the repository root:

```sh
make dev db-migrate geo-worker-up
make geo-test geo-test-integration
```

The first test suite runs in the GDAL container. The second signs in to the API,
uploads the synthetic demo files and compares the stored drafts with the seed.
It also publishes a changed beat layer and checks detection matches, grants
and alert history. The worker handles the upload and review. The API publishes
the version and re-matches detections through the Go job queue. See the
[API guide](../api/README.md#layer-imports) for the upload form.

## Satellite footprints and tree cover

The public Compose stack includes an optional `public-enrichment` worker.
Set `FIMRA_REFERENCE_DIR` in the public environment file to the absolute
path to the [reference root](../../tools/reference-data/README.md) or to a
particular build directory. The worker opens the tree-cover COG read-only
and pins the version from `manifest.json`. For a native Python run, set
`FIMRA_DATABASE_URL` or the PostgreSQL connection environment variables
and run `python services/geo-worker/detection_enrichment.py --help`.

The worker stores footprints for shared VIIRS, MODIS, Sentinel-3 SLSTR and
Meteosat detections. It uses feed scan and track sizes in metres, including
the NOAA NODD dimensions derived from pixel position. Missing or invalid
dimensions fall back to 375 m for VIIRS and 1 km for MODIS and SLSTR. A
`scan_azimuth_deg` value, when supplied as degrees clockwise from true
north, sets the angle of the scan edge. Current feeds without that bearing
use a WGS 84 rectangle with scan east–west and track north–south. This is an
approximation of the actual swath. Meteosat uses the native geometry already
stored in `lsasaf_footprints`. Detections from that feed without a native
polygon wait for it to become available.

Each ingestion transaction queues the new shared detection IDs. A separate
bootstrap cursor covers rows already present at migration time. The jobs
commit at most 1,000 rows at a time by default and can restart from the last
completed batch. They use a single worker and a 64 MiB GDAL cache. The worker
reads only the COG cells overlapping each footprint. For axis-aligned
rectangles it calculates the overlap directly, and for other shapes it
intersects the polygon with the raster cells. Both paths area-weight the
cells by latitude.

`shared_detection_enrichment` exposes geometry, method and version, and the
share of **Tree cover (ESA WorldCover 2021)** as a percentage. A missing raster
cell anywhere inside a footprint makes the share unknown. The worker records
the reference and sampling versions even for these footprints. It resamples
when either version changes. The threshold comparison is inclusive, and
`in_tree_cover` is unknown until there is an activated threshold for the
reference and sampling version and a covered footprint. Agency point matching
and routing still use their existing rules and can use this view as extra
evidence.

### Recorded forest and places that are hot all year

A host can also count pixels that lie on recorded forest, which can have few
trees. `tools/reference-data/recorded_forest.py` draws a private forest file on
the tree-cover grid, without the places that are hot all year. Keep the result under the reference folder and set
`FIMRA_RECORDED_FOREST` to its path in the container, for example
`/reference/forest/recorded-forest-v1.tif`. The worker then writes each pixel
with at least half its area on recorded forest to `detection_recorded_forest`.
A hotspot counts when `in_tree_cover` is true or its pixel is in that table.

Mines, factories and kilns can stand among trees. To leave their heat out, copy
the publisher's `.publisher/steady-heat.json` under the reference folder with
its month in the name, and set `FIMRA_STEADY_PLACES` to its path in the
container, for example `/reference/forest/steady-heat-2026-12-01.json`. The
worker writes each pixel with at least half its area on these places to
`detection_steady_heat`. Such a hotspot never counts, even in tree cover. It is
published as `outside_tree_cover`, so the totals for all land stay the same. The
copy does not change each month as the publisher's own list does, so every
season is counted with one list. For a new list, save a new file and mark the
past again.

Unknown tree cover stays unknown. The map, totals, seasons and fires all use
these rules. The files and the marks stay on the host, and nothing published says
which rule a hotspot met.

Mark the past, newest day first, then count the past fires again and let the
event worker catch up. The live
workers redo the last three days themselves, and the publisher rebuilds each
day that changed. Run both commands in steps and watch the publisher.

```sh
enrich place-marks --from "$BACKFILL_FROM" --until "$BACKFILL_UNTIL"
public_compose run --rm --no-deps public-fire-links \
  python fire_links.py recount --from "$BACKFILL_FROM" --to "$BACKFILL_UNTIL"
public_compose run --rm --no-deps public-fire-events \
  python fire_events.py backfill --from "$BACKFILL_FROM" --to "$BACKFILL_UNTIL"
```

To drop a rule, unset its variable, recreate the enrichment service, delete the
rows of `detection_recorded_forest` or `detection_steady_heat`, and run the
recount and the event backfill again.

### Heat mostly on farmland

Recorded forest can contain fields. The optional farmland rule counts heat that
is mostly on mapped cropland under other land, not on the map. It is off until
the publisher has `FIMRA_PUBLISH_FARMLAND_RULE=1`, and off adds nothing to the
public files.

A VIIRS hotspot on the map is a field pixel when all of these are true of the
record that stands for it:

- Cropland (class 40 of ESA WorldCover 2021) covers at least 65% of its footprint.
- The land cover map covers at least 99% of its footprint.
- Its tree cover is below 50%.

A fire moves to other land when each of its VIIRS hotspots on the map is a field
pixel. Its size does not matter. A hotspot without a fire is judged alone. The
whole fire stays when one of its VIIRS hotspots is within 1 km and 24 hours of
another mapped VIIRS hotspot with at least 50% tree cover. Distances are between
pixel centres, and both limits are included. The rules for steady heat come
first. A pixel with unknown land data stays on the map. Hotspots of other
sensors stay as they are, and they do not keep a fire's page.

Nothing changes in the ledger, and nothing is deleted. The moved hotspots are
published as `outside_tree_cover`, so the totals for all land stay the same. A
moved fire has no page, no redirect and no line in a list. The publisher applies
the rule again in each snapshot and keeps its decisions in
`.publisher/farmland.json`. It judges a fire again when its hotspots, their
copies, their land data or the hotspots of the days around it change. A later
hotspot in tree cover can therefore bring a fire back, with its old ID.

`detection_crop_share` holds the two land shares, only for VIIRS pixels on
recorded forest with less than half tree cover. The live worker stores them for
new pixels when `FIMRA_CONTEXT_REFERENCE_VERSION` is set. Store the past with the
job below. It uses the land cover that a pixel already has, samples the rest,
works in short statements and rests at least half of the time. You can stop it
and start it again. It skips what is stored and prints the `--after-id` value
that saves the scan. Run it again after each `place-marks` run.

```sh
enrich crop-share
public_compose run --rm --no-deps public-publisher python farmland_report.py
```

The report is read only. It counts the old and the new map for each season,
month, state, sensor, time of day and fire size, and lists each large fire that
would move. `--json` lists every moved fire. Do not publish that list.

Apply the runtime grants after the migration and before you recreate the
enrichment service. Without them the live worker says so in its log and stores
no crop shares.

### Run after the archive backfill

From the repository root on the public host, set the existing public
Compose project and environment file. Set `BACKFILL_FROM` and
`BACKFILL_UNTIL` to the UTC dates for the archive coverage, with
`BACKFILL_UNTIL` exclusive. Set `CALIBRATION_DIR` to an absolute path
outside the repository and outside the public file directory.

```sh
public_compose() {
  docker compose -p "${PUBLIC_PROJECT:-open-fimra-public}" --env-file "$PUBLIC_ENV" \
    -f deploy/compose/compose.public.yml "$@"
}
enrich() {
  public_compose run --rm --no-deps public-enrichment python detection_enrichment.py "$@"
}

public_compose run --rm --build public-migrate
public_compose build public-enrichment
enrich footprints
enrich shares

mkdir -p "$CALIBRATION_DIR"
public_compose run --rm --no-deps --user "$(id -u):$(id -g)" \
  -v "$CALIBRATION_DIR:/reports" public-enrichment \
  python detection_enrichment.py calibrate \
  --from "$BACKFILL_FROM" --until "$BACKFILL_UNTIL" --output-dir /reports
enrich fixed-heat --from "$BACKFILL_FROM" --until "$BACKFILL_UNTIL"
```

Calibration reads shared FIRMS standard-processing detections in that
window. It reports distributions and threshold counts overall, by month,
by satellite and by month and satellite in `tree-cover-calibration.md`
and `tree-cover-calibration.json`. It compares up to 5,000 deterministically
sampled footprints at 75% and 125% of their linear size. The recommendation
favors thresholds close to majority tree cover with low sensitivity to
these size changes. Review local evidence alongside the report before
activating a threshold. To activate the chosen percentage with a new,
immutable version, run these commands:

```sh
enrich set-threshold --version "$THRESHOLD_VERSION" --threshold "$THRESHOLD_PERCENT"
enrich shares
public_compose --profile enrichment up -d public-enrichment
```

The service processes new detections and follows the reference's
`current` pointer when mounted by its root. Re-run calibration and set a
new threshold version when the reference changes. These jobs fill the
database for later publication.

### Batch timings

On an Apple M2 Pro with the worker and shared PostGIS in OrbStack, a
single process enriched 40,000 synthetic detections against the
read-only `india-v1` COG. The detections were 80% VIIRS and 20% MODIS,
spread across the reference bounds. The geometry batch ran at about
4,120 detections per second and the share batch at about 1,138
detections per second, including database reads and writes. At those
rates, one million detections take about 4 minutes for footprints
and 15 minutes for shares. Disk speed, locality, and the number of
rotated or native Meteosat footprints affect the share rate. On a
separate warm-cache sample of 10,000 rectangles, direct overlap
ran at about 5,678 per second and polygon intersection at about
735 per second.

The calibration report took 8.4 seconds for this archive with its
5,000-footprint sample. Fixed-heat detection scanned the same
archive in 1.4 seconds. Calibration keeps the sample size fixed as
the archive grows. Both commands also scan the selected time window.

### Review fixed-heat sites

The detector looks for low tree-cover detections in the same 500 m
equal-area grid cell. It requires 12 distinct observation days in at least
eight months, at least 300 days between first and last observation, and at
least three observed months outside the fire season. The default
off-season is July through December. Set `--off-season-months` to the
months appropriate for the study area. Use at least 330 days of input.
`--max-tree-cover` defaults to 10%. The detector excludes Meteosat pixels
because their coarse footprints offer weak evidence for such small sites.
A grid boundary can split nearby observations into separate candidates.

The `fixed_heat_sites` table stores the grid cell, review status and
evidence including observation days per month, observed tree-cover range
and detector settings. Review `active` candidates and set their
`review_status` to `confirmed` or `rejected` by grid cell. The view marks
low-share detections in an active, confirmed cell with the flag and reason.
A rerun preserves reviews for the same reference, sampling method and
detector settings. It deactivates sites that no longer satisfy the evidence
requirements for the chosen window.

Run the synthetic database workflow with `make detection-enrichment-test`
after `make worktree-db` in a shared-stack worktree.

## How imports work

- The API saves each file under a generated name in `FIMRA_UPLOAD_DIR`.
  Compose mounts the same directory read-only in the worker. Files remain there
  with their drafts so the original can be checked later.
- The API inserts a `geo_jobs` row in the same database transaction as the
  draft and audit entry. River still handles Go jobs. The Python worker polls
  its own table in the shared PostgreSQL database, using
  `FOR UPDATE SKIP LOCKED` so two workers cannot take the same job.
  Its lock lasts until draft data, review items and status commit together.
  If the process stops before commit, PostgreSQL rolls back and the job is
  available to another worker. A file that cannot be imported gets a failed
  status and a blocking review item.
- GeoJSON and KML use their file format's default coordinate system when
  implicit. A Shapefile needs its projection file. Geometry is stored in
  WGS 84 (EPSG:4326) and area in square metres using EPSG:7755. A source layer
  may contain up to 20,000 features and one million coordinates. ZIP and KMZ
  files may contain up to
  128 entries and 128 MiB after unpacking.
- Hierarchy drafts go into `draft_units`. They have their own paths, parent
  codes and parent paths. Each child layer can use a ready parent draft or
  current published parents. When a branch skips an optional sub-division
  or section, its parent code names the next unit up the branch. A missing parent code
  gets a suggestion from the largest shared area. A missing unit code gets a
  suggestion based on its name, such as `B16` for `Beat 16`. Unresolved paths
  are saved empty for review. Role grants follow the current paths in `units`.
  At ingest, matching uses unit versions covering the observation time.
- A map unit with the same path, or the same code under the same parent, is
  the same current unit. Units typed as a list have no shape; otherwise one of
  them with the same name under the same parent is the same unit and keeps its
  path, people and cases. Listed units the map leaves out are named in review,
  because publishing closes them.
- Overlaps larger than one square metre go to review. Required levels also
  check gaps against the parent footprints or the workspace boundary
  at the root level. When there is no reference footprint, it looks for
  enclosed gaps. A forest draft uses the selected coverage draft or the
  workspace's deepest current territorial level to check for forest outside
  the units. Interior holes and missing forest codes are recorded as review
  items while preserving the source features.
- Forest and hierarchy features are polygons. Exclusion and analysis layers
  can also hold points and lines. Non-hierarchy drafts store geometry and
  unmapped attributes in `layer_features`, linked to a draft version. Each
  review item goes into `layer_import_problems`. A large review list shows
  the first 2,000 items and a blocking item telling the user to fix and retry.

## How exports work

- The API saves each request in `exports` and the permitted rows in
  `export_rows`, in one transaction. The worker claims a pending export with
  `FOR UPDATE SKIP LOCKED`, reads its rows by key, writes the file and marks it
  ready in the same transaction. It never decides which rows a user may see.
  The [API guide](../api/README.md#how-the-rows-are-chosen) explains how the
  database stops the row set from growing.
- Files go to `FIMRA_EXPORT_DIR`, mounted read-write at `/exports`. The worker
  writes into a `.part` directory and moves the finished file into place.
- GeoPackage and Excel keep the note in `export_note` and `export_fields`
  tables. Shapefile, GeoJSON, FlatGeobuf and both CSV formats are zipped with a
  `README.txt` note. KML is a KMZ file with `doc.kml` and `README.txt`.
- Date and time fields are native in GeoPackage, GeoJSON and FlatGeobuf. Other
  formats hold UTC text such as `2026-01-31T09:45:00Z`. CSV files come with a
  `.csvt` file of column types. The longitude and latitude CSV has no
  coordinate system in the file, and the note gives it.
- Shapefile names are limited to 10 characters. Fixed fields have set short
  names, such as `det_id` and `obs_time`. Hierarchy fields keep the first seven
  characters of the level and end in `_cd` or `_nm`, with a digit when two
  names would clash.
- Excel needs no extra library: GDAL's XLSX driver writes it. The GDAL build
  in the container has the plain KML driver, which reads back only each
  placemark's name and description. QGIS builds with LIBKML show every field.
  `readback.py` lists the KML schema fields for that reason.

Run `python readback.py FILE` in the container to describe any export with
OGR. `make export-test-integration` does this for every format it downloads.

## How situation reports are drawn

- The API works out each report with the requester's grants and saves it in
  `situation_reports`, in the request's transaction. The worker claims a
  pending report with `FOR UPDATE SKIP LOCKED`, draws the saved report with
  [situation_report.py](situation_report.py) and stores the PDF and its page
  count in the same row and transaction. It never reads alerts, detections or
  grants, so it cannot add anything the requester may not see. A report that
  cannot be drawn is marked failed with a plain-English reason.
- [ReportLab](https://www.reportlab.com/opensource/) writes the PDF. It is
  open source under the BSD licence, which can be combined with the AGPL, runs
  inside the worker with no outside service, and is pinned in the lock file
  with its dependencies, including HarfBuzz bindings for text shaping. It draws tables
  that continue across pages and vector shapes, so the map stays sharp when
  printed. A browser-based renderer would need a headless browser in the
  image, and an HTML renderer such as WeasyPrint needs system libraries for
  text layout; both are much larger for the same result.
- The map is drawn from the shapes saved in the report: the unit's outline,
  the units one level down, published forest and the alerts. It uses a simple
  projection with north up that keeps shapes true near the centre of the
  unit. The web map and report use the same marker shapes and age colours.
  A slash marks closed alerts and incidents in both browser print and PDF.
  Labels that would cover each other are left out.
- Pages are A4 with a footer naming the report and its page number. The image
  includes Noto Sans and Noto Sans fonts for Devanagari and Bengali under the
  SIL Open Font License. The worker embeds the fonts it uses in each PDF and
  shapes the script text with HarfBuzz. It uses the light colours from
  [tokens.json](../../docs/design-system/tokens.json).
- `make geo-test` draws synthetic reports, reads them back with pypdf and
  checks their text and page count. `make situation-report-test-integration`
  makes a report as each demo user through the API, waits for this worker and
  checks each PDF with [report_check.py](report_check.py). pypdf is in the
  lock file for these checks only.

## How XLSForm conversion works

XLSForm is the spreadsheet form format of ODK, which many departments already
know. The worker converts an XLSForm workbook into a draft form in the
[Open FIMRA form format](../../packages/form-schema/SPEC.md), and writes a form
back out as a workbook. [xlsform.py](xlsform.py) maps the sheets and
[xlsform_expr.py](xlsform_expr.py) translates the expressions.

### Commands

```sh
make xlsform-import FILE=path/to/form.xlsx          # draft form and review report in .xlsforms/
make xlsform-export FILE=packages/form-schema/examples/first-report.json
make xlsform-import FILE=form.xlsx OUT=some/folder  # write somewhere else
make xlsform-odk-check                              # export every example and convert it with pyxform
make db-up db-migrate xlsform-test-integration      # run conversion jobs on the database
```

Both conversions write a `.report.txt` file beside their output and print it.
`.xlsforms/` is ignored by Git, and so are all `.xlsx` files: spreadsheets are
written by commands and tests, never committed. `make geo-test` runs the unit
tests, including the round trip of every example form.

### Reading the workbook

- Only `.xlsx` workbooks are read. Save an `.xls` file or a Google Sheet as an
  Excel Workbook first.
- [openpyxl](https://openpyxl.readthedocs.io/) reads and writes the workbook,
  with [defusedxml](https://github.com/tiran/defusedxml) so that a crafted file
  cannot use XML entity tricks. Both are small, pure Python and under permissive
  licences (MIT and the Python licence), and openpyxl needs only `et-xmlfile`.
  GDAL's spreadsheet driver is not used here: it reads each sheet as a table
  of features with guessed column types, while the converter needs every cell
  as written and its sheet row for the review report.
- A workbook may be up to 10 MB, unpack to at most 64 MB in 512 parts, and have
  at most 10,000 rows on a sheet.

### One validator

Every draft is checked with the Go validator from `packages/form-schema`,
built into the image as the small `formcheck` command
([cmd/formcheck](../../packages/form-schema/cmd/formcheck/main.go)). Compose
passes that folder to the image build as a second build context. The worker
sends the draft as JSON on standard input and reads back the same problems
the core API and the web app would report. There is no Python copy of the
rules to drift from the others. The importer also asks the validator about
each pattern on its own, so a pattern that the form format does not allow is
left out with the validator's own message instead of failing the whole form.

A draft that the validator refuses is never saved: the job fails and the
problems go into its review report.

### The review report

Each entry names the sheet, the row, the column and the question's key where
they apply, and says in plain English what was changed or left out and why.
For example:

```
- survey sheet, row 5 (staff_count): “2” in the default column was not imported, because the form format has no default answers.
- survey sheet, row 13 (cause_other): The relevant expression “${cause} = 'other' and ${patrol_date} = today()” was not imported, because it compares “patrol_date” with today(), and the form format compares answers only with fixed values. It is always shown now.
```

Nothing is dropped without an entry. This includes question types the format
does not have, such as notes, barcodes, audio and the automatic `start` and
`end` values. It also covers columns such as `default`, `required_message`,
media and `bind::` columns, `or_other` lists, lists from files, unknown
appearances and sheets, settings, and every expression or part of a
constraint that cannot be translated exactly. Renamed keys and choices are
listed too. A
question shown only when a question that was left out is answered keeps the
question and loses the condition, with an entry saying so.

An export also gives notes, such as which Open FIMRA columns ODK ignores and
that ODK cannot fill in values from the alert.

### What maps to what

| Form format | XLSForm |
|---|---|
| `id`, `version`, English title | settings `form_id`, `version`, `form_title` |
| Section, group | top-level `begin_group`, nested `begin_group`. Questions outside any group go into a section called “Questions”. |
| Repeating group | `begin_repeat` |
| Description of a section or group | `hint` on the group row |
| `text`, `number`, `date`, `time`, `date-time` | `text`, `integer` (no decimal places) or `decimal`, `date`, `time`, `dateTime` |
| `single-choice`, `multiple-choice` | `select_one list`, `select_multiple list` and the choices sheet |
| `point`, `track`, `polygon` | `geopoint`, `geotrace`, `geoshape` |
| `photo`, `signature`, `file` | `image`, `image` with appearance `signature`, `file` |
| `calculated` | `calculate` with a `calculation` |
| `alert-value` | a read-only question of the matching type, with `fimra_alert_value` |
| `required`, `requireWhen` | `required` as `yes` or as an expression |
| `showWhen` | `relevant` |
| Limits, patterns, `notInFuture` | `constraint`, such as `. >= 0 and . <= 100`, `string-length(.) <= 80`, `regex(., '^[0-9]{10}$')`, `. <= today()`, `count-selected(.) >= 1` |
| `patternHint` | `constraint_message` on a text question |
| Cascading `parent` | `choice_filter` written as `column = ${parent}`, with the parent's choice in that column of the choices sheet |
| Translated texts | `label::Hindi (hi)` style columns, with `default_language` in settings |
| Widgets | appearances `multiline`, `counter`, `minimal` and `columns-pack` for paragraph, stepper, dropdown and buttons |

Conditions and calculations use the same parts of XPath both ways: `${name}`,
`=`, `<` and the other comparisons, `and`, `or`, `not()`, `selected()`,
`date()`, `date-time()`, `decimal-time()`, `+`, `-`, `*`, `div`, `sum()`,
`count()`, `round()` around a whole calculation for its decimal places,
`area(…) div 10000` for hectares, `distance(…) div 1000` for kilometres and
`(decimal-date-time(end) - decimal-date-time(start)) * 24` for hours. A plain
`area()` or `distance()` keeps its ODK meaning of square metres or metres.
Two details keep meanings exact:

- In XLSForm, `${f} != 'x'` is true when `f` is unanswered, and the form
  format's `not-equals` is not. So `!=` imports as `not` around `equals`, and
  `not-equals` exports as `(${f} != '' and ${f} != 'x')`.
- ODK finds a `regex()` pattern anywhere in the answer, while the form format
  matches the whole answer. Only patterns written between `^` and `$` import,
  and exports add them.

What XLSForm has no column for goes in extra survey columns, which ODK tools
ignore: `fimra_stage`, `fimra_unit`, `fimra_decimals`, `fimra_min_count`,
`fimra_max_count` (fewest and most entries, photos or files),
`fimra_max_size_mb`, `fimra_accept`, `fimra_max_accuracy`, `fimra_alert_value`,
`fimra_widget`, `fimra_width`, `fimra_collapsed` and `fimra_item_label`. When a
workbook has no `fimra_max_count` column, an `image` or `file` question takes
one photo or file, as in ODK. The `open_fimra` sheet holds the title's
translations, the description, the languages, the stages and the pages, one
row each.

### Round trips

Every example form in `packages/form-schema/examples`, including the five
starter-pack drafts, is exported, imported again and compared. The test passes
when the result is equivalent to the original, which means equal in every
property and order except:

- `$schema`, which only helps editors;
- the order of `layout.items`, which hold one display setting per item;
- a shared list used by only one question, which is the same as that question
  holding the choices itself. A list named after its only question imports as
  the question's own choices.

The round trip also gives an empty review report. Numbers are compared by
value, so `1` and `1.0` are equal.

### Conversion jobs

The API saves a request in `form_conversions` (migration 22). An import row
holds the uploaded workbook and its file name, and an export row holds a form
definition. The worker claims a pending row with `FOR UPDATE SKIP LOCKED`,
converts it and saves the result in the same transaction: the draft form, or
the workbook, and the review report. A failed job keeps its reason in
`error_message` and the details in `report`. Files are small, so both
workbooks live in the row rather than in the upload or export folders.

The forms tables and endpoints come with the forms slice, so no endpoint uses
these jobs yet. Wiring them in takes a few steps:

1. An upload endpoint saves the workbook in a new `form_conversions` row, with
   the workspace and the requester's subject, in the same transaction as its
   audit entry.
2. A status endpoint returns the row's status, report and error to the same
   requester. When it is ready, the forms service copies `draft_form` into a
   new draft form version and may then delete the row.
3. A download endpoint inserts an export row from a form version and, when it
   is ready, serves `result_file` as
   `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.

## Fire Map terrain

From the repository root, build the reference tooling and run the terrain
builder against the existing `india-v1` reference.

```sh
source "$HOME/.config/open-fimra/project-env"
make reference-image terrain-image
make terrain-build REF_VERSION=india-v1 TERRAIN_VERSION=india-v1 \
  FIMRA_INGEST_BOUNDS=66,5,100,39
make terrain-test
```

`FIMRA_REFERENCE_ROOT` defaults to `$HOME/fimra-data/reference`.
`FIMRA_TERRAIN_ROOT` defaults to the `terrain` subdirectory of that root.
The builder caches anonymous GLO-90 COGs there in
`dem-copernicus-glo90-2021/` and emits both archives and a size, checksum
and provenance manifest in `terrain/india-v1/` under the reference root
with the default paths. A changed build needs a new `TERRAIN_VERSION`.
The container is capped at 2 GiB RAM and two CPUs. Allow about 8 GB of disk
space for the nationwide source cache and build.

The relief uses the public AWS copy of Copernicus DEM GLO-90, release
2021. The Full, Free & Open licence permits adaptation and redistribution
with source credit and the liability notice. Both are in the archive
metadata and the site's data credits. [AWS Open Data registry](https://registry.opendata.aws/copernicus-dem/)
and [COP-DEM-GLO-90-F licence](https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf#page=19).

GDAL reprojects the elevation and the reference's ESA WorldCover tree-cover
fraction COG once into aligned scratch rasters with overviews. The builder
reads 256 px Web Mercator tiles directly from those grids at zooms 5–10.
Overlapping elevation windows provide slope samples across tile edges.
Four light directions give shaded relief. The reference's Natural Earth
land layer masks both sets of tiles, and a 60 km feather blends across
the rectangular coverage edge. Lossless WebP preserves alpha at the
coastline and keeps tree cover and relief in separate PMTiles archives.
See the [data host installation steps](../../deploy/README.md#fire-map-terrain).

## Polar overpass inventory

The `overpasses` Compose profile runs `public-overpasses` on the public
data host. It stores GP elements and predicted passes in PostGIS. The worker
recomputes the interval from ten days ago through two days ahead every 30
minutes. It requests each live catalog entry at most once every two hours.
The database cache survives worker restarts. A failed request pauses polling
for at least two hours and honors a longer `Retry-After` window. Cached
elements remain available.

From the public deployment checkout after updating to the release, run the
following with the existing private environment file. Compose applies
migration 00053 before starting the worker. The profile enables the job.
It needs no new credentials or environment variables.

```sh
docker compose -p open-fimra-public --env-file .env.public \
  -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
  --profile overpasses up -d --build --wait public-overpasses

docker compose -p open-fimra-public --env-file .env.public \
  -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
  --profile overpasses logs --tail=30 public-overpasses
```

### Archive elements

Live polling collects NOAA-20 (43013), NOAA-21 (54234), Aqua (27424),
Sentinel-3A (41335) and Sentinel-3B (43437). To fill gaps since 2024, use the
[CelesTrak GP historical request form](https://celestrak.org/NORAD/archives/request.php)
and request CSV or JSON attachments for the missing intervals, with up to
seven extra days on each side for elements near the interval boundaries.
The form allows up to 10 requests per 24 hours and 20,000 records per request.
Request smaller date ranges if needed. Import the attachments from private
storage. Suomi NPP (37849) and Terra (25994) use archive imports only. The
predictor stops at the reported end of science acquisition for each mission.
Terra uses the end of December 1 UTC because NASA reports the date without a
UTC stop time.
[NASA Suomi NPP notice](https://forum.earthdata.nasa.gov/viewtopic.php?t=8367) ·
[NASA Terra notice](https://www.earthdata.nasa.gov/data/alerts-outages/new-terra-observations-ended-december-1-2026)

```sh
docker compose -p open-fimra-public --env-file .env.public \
  -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
  --profile overpasses run --rm --no-deps -T \
  -v /absolute/private/archive.csv:/input.csv:ro \
  public-overpasses python fire_passes.py import-gp /input.csv
```

Use the same `docker compose … run --rm --no-deps -T public-overpasses`
prefix with these commands. Use intervals of up to 31 days for archive runs.

| Command | Result |
| --- | --- |
| `python fire_passes.py refresh --from 2024-01-01 --to 2024-01-08` | Fill the inventory for an archive interval using stored GP. |
| `python fire_passes.py predict --from 2024-01-01 --to 2024-01-02 --point 81.335 20.455` | Predict scan windows at a WGS 84 point given as longitude then latitude. Use `--h3 CELL` for an H3 cell centre. |
| `python fire_passes.py validate --from 2024-01-01 --to 2024-01-02 --limit-per-source 5000` | Report match rates and time offsets for sampled installation FIRMS and NOAA NODD detections. |
| `python fire_passes.py refresh-delivery --from 2024-01-01 --to 2024-01-02` | Reconcile delivery for passes already inventoried in an archive interval. |
| `python fire_passes.py validate-delivery --from 2024-01-01 --to 2024-01-02` | Report receipt shares, missed and pending counts, and arrival delays over a past interval. |

The current endpoint serves the latest GP set. The nearest stored epoch
drives each predicted orbit. Elements within three days of the scan time
are fresh. Predictions from elements three to seven days away are stale.
Intervals beyond seven days are missing. Stale and missing intervals
represent unavailable evidence for expected-pass counts. Importing a newer
set improves predictions for nearby times and leaves distant archive gaps
missing. Archived passes outside the rolling interval remain available
for cluster references.

### Pass keys and prediction limits

Pass IDs follow the calibration key shape
`satellite|instrument|orbit|revolution`, using the GP revolution number
at the ascending node with wraps resolved. One orbit keeps its ID across
UTC midnight and GP updates. Calibration's granule and time bucket keys
remain usable for replay of observations with incomplete element history.
The inventory stores provenance, UTC entry and exit rounded outwards to
the 20-second sampling grid, and a bounding rectangle of the swath over the
India ingest envelope (66°E–100°E, 5°N–39°N). This rectangle is a coarse
spatial filter. Refine at the location using the stored GP and local scan
model. A recalculated pass whose swath moved outside the envelope is kept
with `in_region = false` so its ID remains available.

Predictions use SGP4 with WGS 72 gravity and a rotating WGS 84 ground track
with mean sidereal time. Across-track distances use a spherical Earth
approximation. Nominal swaths are ±1,520 km for VIIRS, ±1,165 km for MODIS,
and 500 km on the left and 900 km on the right in the direction of flight
for SLSTR's asymmetric nadir swath. Pixel sizes estimate geometric growth
from nadir, including VIIRS across-scan aggregation. Day or night
comes from the Sun's estimated elevation at the predicted point and time.
Offset, swath-edge position and a nominal one-scan window are model
estimates. Count an expected pass only when the location and time match a
fresh prediction. Feed operation, eligible coverage and cloud state are
separate evidence.
[NOAA VIIRS](https://www.star.nesdis.noaa.gov/atmospheric-composition-training/satellite_data_viirs_granules.php) ·
[NASA MODIS](https://modis.gsfc.nasa.gov/about/design.php) ·
[Copernicus SLSTR](https://sentiwiki.copernicus.eu/web/s3-mission) ·
[SLSTR geolocation ATBD §5.5.3](https://sentinels.copernicus.eu/documents/247904/349589/SLSTR_Level-1_ATBD.pdf#page=138)

Validation treats FIRMS acquisition times as minute-wide intervals and uses
the recorded start and end for NOAA NODD granules. It compares them with
the predicted local scan time using a two-minute tolerance outside the
recorded interval. Offsets are signed seconds from the reported start. The
interval residual measures how far the prediction lies outside the reported
interval. Rates are per detection, grouped by source and satellite, and
include a separate count of missing elements. A dense hotspot granule can
contribute many detections. The command reads the earliest detections in
the interval up to the configured limit per source.

For local tests on the migrated worktree database, run `make pass-inventory-test`
with `PASS_PYTHON` set to a Python environment with the pinned `sgp4`, `h3`,
`shapely` and `psycopg[binary]` versions from `requirements.lock`.

### Pass delivery and location evidence

Migration 00054 adds private granule receipts and one delivery row per pass,
source and product. Rebuild `public-api` and `public-overpasses` together to
enable receipt capture and reconciliation. The worker reconciles delivery
alongside its rolling inventory every 30 minutes. After an older FIRMS
backfill, run `refresh-delivery` for the affected inventory interval. A
historical `refresh` also reconciles delivery for its predicted passes.

NOAA NODD and CDSE use successfully read sparse granules and their native
footprints, including granules with zero fire pixels. Older detections can
still provide positive evidence. FIRMS reports successful sparse area
responses from the standard public ingest bounds. NRT responses must cover
the scan window and arrive after the four-hour grace. A standard-processing
backfill for the whole window supplies archive evidence. It can fill a
missing pass while the product's 180-day reporting grace is still open.
Initial NODD and CDSE grace periods are two and four hours respectively.
The delivery report uses fresh regional predictions and shows first local
ingest delays relative to regional pass exit. FIRMS responses without
granule or detection timing have a separate count.

The internal Python interface is `fire_pass_evidence.expected_passes`.
It accepts a WGS 84 Shapely point or small polygon, a UTC time range and an
evidence cutoff. Each physical pass appears once with its product receipts,
local scan window, element confidence, evidence status and cloud state.
Polygon windows are rounded to the 20-second swath grid. The live deadline
uses the last live product's grace. The wording helpers count fresh passes
after the live deadline and supply plural keys for a future Hindi translation.
Tracked and large events can attach [point sky evidence](#pass-sky-evidence)
to due, delivered VIIRS passes.

### Pass sky evidence

Method `noaa-jrr-cloudmask-v1` samples NOAA/NESDIS VIIRS Enterprise Cloud
Mask v3r2 from NODD. The Active Fire class raster lacks a full geolocation
grid in the file used by the sparse connector. Its receipts supply the
candidate sensing windows and footprints. The 750 m Enterprise Cloud Mask
matches by spacecraft and exact granule start and end and supplies its own
geolocation. The LSA SAF FRP-PIXEL QualityProduct describes Meteosat scans
on a different grid and schedule. [NOAA Active Fire and Cloud Mask terms](https://registry.opendata.aws/noaa-jpss/#license) ·
[EUMETSAT CC BY 4.0 usage and attribution](https://lsa-saf.eumetsat.int/en/data/data-access/).

The event worker queues only fresh, due, delivered NOAA-20 and NOAA-21
opportunities at the point inside the last VIIRS outline, with a matching
Active Fire footprint. It queues newly due passes for 12 hours and retries
missing objects for up to a day. It shares each ranged read across the
queued points for that object and processes at most six granules per live
cycle, outside the ledger transaction. It reads only geolocation, class
and quality chunks. The database stores one result per pass, point and
method, with the product, S3 evidence key and receipt time when available.

A point must fall inside the estimated cell of its nearest geolocated
pixel. At quality flag 0, cloud mask class 0 means clear and 3 means cloudy.
Probable classes, missing or poor-quality pixels and conflicting granules
give unknown. Missing receipts and unsupported passes also give unknown.
Dossiers group delivered passes without a detection by sky class and count
missing deliveries separately. The clear-sky badge requires that the
latest due pass was delivered and sampled clear. This is evidence at a
point. Satellites can miss heat under clear skies.
[NOAA cloud-mask fields and class definitions](https://www.star.nesdis.noaa.gov/pub/smcd/assistt/michael.butler/ecm-vnv/CloudMask/index.html) ·
[NOAA v3r2 quality field](https://www.star.nesdis.noaa.gov/pub/smcd/assistt/yxhe/snowmask/compare2_2/CloudMaskQualFlag/index.html).

#### Upgrade the public data host

Use the public stack's existing `public_compose` function. Apply migration
00068 and grant access to the event worker. Rebuild the event worker and
publisher together so the publisher can read the new revision fields.

```sh
public_compose run --rm --build -T public-migrate
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-sky-grants.sql
public_compose up -d --build --wait public-fire-events public-publisher
```

Set `FIMRA_FIRE_SKY_COLLECT=1` in the public host env file to collect samples
and recreate `public-fire-events`. Leave `FIMRA_FIRE_SKY_APPROVED_METHOD`
empty while reviewing. After enough days of collection, run the following
with the collection interval in UTC. Use an exclusive end.

```sh
public_compose run --rm --no-deps -T public-fire-events \
  python fire_pass_sky.py --from "$sample_from" --to "$sample_to" --record
```

The report samples up to 60 native fire pixels from eligible downloaded
granules and compares consecutive passes within 90 minutes at the same
tracked location. It prints unknowns and the full transition matrix.
Passing requires at least 30 clear fire pixels, no cloudy fire pixels,
at least half of all fire controls clear, and at least 70% agreement
across comparable adjacent locations from at least 10 distinct pass
pairs, with at least four clear and four cloudy samples in those pairs.
Adjacent passes can see changing clouds. Use agreement as a
consistency check. A failing report exits with status 1. The `--record`
option records a passing result. After reviewing it, set
`FIMRA_FIRE_SKY_APPROVED_METHOD=noaa-jrr-cloudmask-v1` and recreate
`public-fire-events`. Both the recorded result and the matching setting
are required. Active events pick up the new evidence on their normal
status refresh. Published revisions are versioned records.

## VIIRS pass clusters

The public data stack's `events` profile runs `public-pass-clusters` under
a dedicated database role. It uses `calibration-v1` from the parameter registry.
A fresh inventory window must uniquely contain the canonical observation in
time and space. Other observations use their native granule key when available
or the calibration's UTC 15-minute slot. Each pass uses the union of its
calibrated VIIRS member footprints. The stored primary area comes from the
earliest representative's canonical assignment. FRP stays in a VIIRS series
for that pass and satellite. Fixed-heat observations form separate components.

The live worker checks the current and previous three UTC dates every minute. It reads
one UTC day at a time with a time halo that includes midnight-spanning passes.
It rebuilds affected passes when observation, enrichment, admin or inventory
inputs change. Cluster rows, member assignments and the day checkpoint commit
together. A day with the same inputs and seal state is skipped on restart.
The pass seals after exit once the configured live deliveries have arrived or
their grace has expired. An inferred pass waits four hours after its latest
acquisition. A standard-processing delivery can still correct a sealed pass.

### Public data host

From the deployment checkout, define a shortcut using the host's existing
private env file. Apply the migrations before provisioning the worker.

```sh
public_compose() {
  docker compose -p open-fimra-public --env-file .env.public \
    -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
    --profile overpasses --profile events "$@"
}
public_compose run --rm --build -T public-migrate
public_compose exec public-db psql -X -U fimra_public -d fimra_public
```

In the database shell create the role once and set a dedicated password
interactively. A URL-safe password can be placed directly in the DSN.

```sql
CREATE ROLE fimra_public_clusters LOGIN;
\password fimra_public_clusters
\q
```

```sh
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/events-runtime-grants.sql
```

Add `FIMRA_PUBLIC_CLUSTERS_DATABASE_URL` to the host's private env file
using `postgres://fimra_public_clusters:PASSWORD@public-db:5432/fimra_public?sslmode=disable`.
Use the same `FIMRA_ADMIN_SOURCE_VERSION` as the publisher. The cluster
worker defaults to `FIMRA_FIRE_TRACKING_VERSION=calibration-v1` and picks
up the public API's FIRMS and NODD configuration for sealing.

```sh
public_compose up -d --build --wait public-overpasses public-pass-clusters
public_compose run --rm --no-deps -T public-pass-clusters \
  python fire_clusters.py backfill --from 2024-01-01 --to "$(date -u +%F)"
```

Use the first UTC day of the installed archive in `--from`. The `--to`
day is exclusive. Repeat the same command after interruption or for older
input corrections. Live work units stop any query after 90 seconds
(`FIMRA_FIRE_STATEMENT_TIMEOUT`). Archive backfills of clusters and links
allow 20 minutes (`FIMRA_FIRE_BACKFILL_STATEMENT_TIMEOUT`), because dense
historical days on a busy shared database can exceed the live limit. For 6.5–7 million observations, the calibration rates
of 1,065 observations/s for export and 410 observations/s for replay imply
roughly **6.1–6.6 hours** of serial work. Budget **8–14 hours** for the
initial run with the time halos, PostGIS writes, CPU limit and the two-second
pause between changed days. This is a planning estimate from calibration
throughput. Measure elapsed time on the host as it runs.

### Compare production and calibration

Run the reference against a processed database from the same worker image.
The command reads current inputs and stored clusters in the same snapshot
for each UTC day. It compares member keys, geographic union and centroid
bytes, aggregate values, provenance and seal state.

```sh
public_compose run --rm --no-deps -T \
  -v "$PWD/tools/fire-event-calibration:/work/tools/fire-event-calibration:ro" public-pass-clusters \
  python /work/tools/fire-event-calibration/validate_pass_clusters.py --fixture
public_compose run --rm --no-deps -T \
  -v "$PWD/tools/fire-event-calibration:/work/tools/fire-event-calibration:ro" public-pass-clusters \
  python /work/tools/fire-event-calibration/validate_pass_clusters.py --from 2026-03-01 --to 2026-03-03
```

## Provisional fire links

`public-fire-links` runs under the `events` profile and the existing
`fimra_public_clusters` role. It writes shadow tables in PostGIS. The group
key comes from the first cluster in acquisition order and can change when
earlier inputs are corrected.

The calibrated VIIRS gate is 400 m plus 300 m per elapsed hour, capped at
3 km and 24 hours, including both limits. A group can take one cluster from
each pass. A cluster that qualifies for multiple groups starts a new group
and records all candidates, including when a dense pass cluster spans two
existing groups. The pass worker already excludes low-confidence pixels
that would connect distinct strong components.

MODIS and SLSTR compare their footprints with assigned VIIRS footprints
within 200 m and two hours in either direction. The worker records a unique
attachment, ambiguity, or unmatched observation, including missing footprint
diagnostics. Coarse pixels contribute only associations. The SEVIRI pilot
uses a 90-minute window and defaults to disabled.

Hotspots from one satellite within 10 minutes of each other count as one pass,
even when their pass keys differ. The tracking tiers, the event products and the
map groups all use this rule. `fire_links.py recount` applies it to stored days
and sends only the fires with a new count to the event worker.

The provisional tier is sighting from one pass, tracked from two, and large
from three passes with at least eight VIIRS detections. Confirmed fixed heat
or at least ten passes with a footprint bounding-box diagonal of at most
2.5 km take the persistent stationary heat class. D2 eligibility requires
at least half of all VIIRS detections to meet the tree-cover threshold.
Detections with unknown tree cover count in the total.

The worker checks four UTC dates every minute and revisits one pending
archive day per stage per cycle. Each UTC day's writes and checkpoint
commit together. Changes to sealed clusters replay the following day as
needed, carrying assignment changes forward through longer chains.
Coarse checkpoints are revisited on both sides of a changed UTC boundary.
Run the same backfill command after interruption or when input corrections
reach dates outside the live window.

### Meteosat-9 IODC pilot

The public API polls the registered LSA SAF MSG-IODC FRP-PIXEL ListProduct
over HTTPS. The connector checks the last 24 hours of 15-minute slots and
stores each validated native grid pixel once. The pilot uses the native
Meteosat-9 footprint. It excludes footprints touching an active confirmed
500 m heat cell. It also screens repeat heat on the native grid by UTC day.
A grid cell is excluded when its hits during that UTC day and its two
adjacent days span at least 24 hours and occupy at least four six-hour UTC
blocks. Late scans inside the live sweep can revise an earlier attachment.

A pixel must be within 200 m and 90 minutes of a sealed VIIRS footprint, with
exactly one provisional group in that gate. A second group of any tier makes
the match ambiguous. A unique group receives the pixel only at the large tier.
Tier changes replay the windows around the group's earlier VIIRS anchors.
The event ledger counts each attached pixel once per nominal scan. It stores
the full series, the pixel count and the first and last Meteosat detection
times on the event revision. When a correction moves a pixel between events,
the ledger revises both events in one transaction. The power total for each
scan adds available Meteosat readings in MW. Scans with no available readings
have a null total.
The pilot has no effect on event identity, VIIRS outlines or pass status.

With `FIMRA_PUBLISH_EVENTS=1`, eligible large-fire dossiers include the
latest 48 detected slots and totals for the full revision. The dossier and
its pinned `rights.json` include the Demonstration status and LSA SAF credit
with the UTC publication year. The Fire Map exposes LSA SAF freshness and
the large-fire series. The general hotspot and area products continue to use
their polar sensors.

#### Enable the pilot on the public data host

Use the existing public data host with the event and publisher roles already
set up. Obtain the operator's LSA SAF account through the
[LSA SAF help desk](https://lsa-saf.eumetsat.int/en/about/contacts/) if needed.
Provision the password as a file outside the deployment checkout, for example
`/srv/fire-map/secrets/lsasaf-password`. Grant read access only to the operator
and the container user (UID/GID 65534 in the public image). For example, use
host owner `root`, group `65534` and mode `0440` on a deployment without user
namespace remapping. The Compose overlay mounts the file read-only at
`/run/secrets/lsasaf_password` in `public-api`.

Set these values in the private host `.env.public`. Put the registered user
name in `FIMRA_LSASAF_USERNAME` and leave `FIMRA_LSASAF_PASSWORD` empty.

```dotenv
FIMRA_LSASAF_ENABLED=true
FIMRA_LSASAF_PASSWORD_FILE=/srv/fire-map/secrets/lsasaf-password
FIMRA_LINK_METEOSAT_ENABLED=true
FIMRA_PUBLISH_EVENTS=1
```

Run from the deployment checkout. Keep the overlay in the Compose invocation
for future API recreations. Migration 00066 adds the revision product and its
current pixel ownership table. Apply the event worker grant after migrating
and before starting the updated worker, even if pilot ingestion remains off.

```sh
public_compose() {
  docker compose -p open-fimra-public --env-file .env.public \
    -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
    -f deploy/compose/compose.public-lsasaf.yml --profile events --profile publishing "$@"
}
public_compose run --rm --build -T public-migrate
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-meteosat-grants.sql
public_compose run --rm --no-deps -T --entrypoint /bin/sh public-api \
  -ec 'test -r "$FIMRA_LSASAF_PASSWORD_FILE"'
public_compose up -d --build --no-deps --force-recreate \
  public-api public-fire-links public-fire-events public-publisher
```

The workers pick up the live window on their next cycles. The publisher
refreshes its cached hotspot files for the restricted source scope. Check its
freshness file for a successful LSA SAF poll. When the first
eligible large fire has a unique attachment, check its `dossier.meteosat`
object and the pinned rights entry for `lsasaf`. Enable the dossier site build
with `PUBLIC_FIRE_DOSSIER=1` after the owner approves the D5 wording. To stop
the pilot's polling and new attachments, set both `FIMRA_LSASAF_ENABLED`
and `FIMRA_LINK_METEOSAT_ENABLED` to `false` and recreate the API and linker.
To withdraw event files from the live catalogue, use the publication switch
and retention procedure in [the event catalogue runbook](#enable-on-the-public-data-host).

### Upgrade the public data host

Use the `public_compose` shortcut above. Stop any running one-off
`public-pass-clusters` archive container built from the previous revision
before resuming it with the new image. Migration 00057 adds the metric
footprint and acquisition clock. The pass worker regenerates those inputs
for earlier checkpoints on its next pass.

```sh
public_compose run --rm --build -T public-migrate
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/events-runtime-grants.sql
public_compose up -d --build --wait public-pass-clusters public-fire-links
```

Both workers use the existing `FIMRA_PUBLIC_CLUSTERS_DATABASE_URL` and
`FIMRA_FIRE_TRACKING_VERSION=calibration-v1`. Keep
`FIMRA_LINK_METEOSAT_ENABLED=false` for this rollout. Use the UTC bounds
of the existing pass-cluster archive run, with an exclusive end date.
For an archive starting in 2024, run these in order.

```sh
archive_from=2024-01-01
archive_to="$(date -u +%F)"
public_compose run --rm --no-deps -T public-pass-clusters \
  python fire_clusters.py backfill --from "$archive_from" --to "$archive_to"
public_compose run --rm --no-deps -T public-fire-links \
  python fire_links.py backfill --from "$archive_from" --to "$archive_to"
public_compose run --rm --no-deps -T \
  -v "$PWD/tools/fire-event-calibration:/work/tools/fire-event-calibration:ro" public-fire-links \
  python /work/tools/fire-event-calibration/validate_fire_links.py --from 2026-03-28 --to 2026-03-29
```

### Compare with calibration

The database command checks persisted temporal and coarse decisions and
provisional group attributes in a read-only snapshot for each date. It
seeds the reference with the prior committed VIIRS assignments and uses
the adjoining committed VIIRS assignments for coarse windows.

To replay the synthetic fixture and sample a busy day from a pinned
calibration feature export, run the following in the calibration Python
environment. The sample reports linker rows per second and process peak
RSS. It measures the linking algorithms and group calculation without
PostgreSQL reads or writes.

```sh
python tools/fire-event-calibration/validate_fire_links.py --fixture
python tools/fire-event-calibration/validate_fire_links.py \
  --features "$HOME/fimra-event-calibration/features-2026-03" --from 2026-03-28 --to 2026-03-29
```

## Publishing

The public publisher runs as a separate geo-worker command. It uses the worker's
PostgreSQL client and GDAL drivers, H3 for cells, and Arrow for streaming CSV
and Parquet in bounded batches. It requires a dedicated public database with
no agency workspaces and an active tree-cover threshold. For the beta use
`tc50-india-v1` at 50% on `india-v1`. Run enrichment alongside the publisher.
Pending enrichment counts as unclassified until the active threshold, reference
and share method agree.

### Run on the public deployment

The country mask is Natural Earth 1:10m (India viewpoint), used privately to
filter regional ingest results to India. Fetch it outside Git and outside the
published directory. The publisher verifies the pinned SHA-256 and selects the
India feature. Set `FIMRA_PUBLISH_MASK` in the public env file to its absolute
host path.

```sh
mask=/srv/fire-map/country-mask.geojson
curl -fL https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_0_countries_ind.geojson -o "$mask"
```

Expected SHA-256 is
`3e67a5a6ddeff3247ca8400cd2514fd4a5ac6e5432823b25d610a7028597d45f`.
The publishing directory and mask file must exist before starting Compose.
Use the same public Compose project and env file as the public API. For example,
from the repository root, with `PUBLIC_ENV` pointing to the deployment env file:

```sh
public() { docker compose --env-file "$PUBLIC_ENV" -f deploy/compose/compose.public.yml "$@"; }

public build public-api
public build public-publisher
public run --rm public-migrate
public run --rm --no-deps public-publisher python publish_fire_map.py once
public up -d public-api public-publisher
public up -d --no-deps --force-recreate public-web
public logs -f public-publisher
```

The one-shot command builds the full retained archive on an empty publication
directory. Repeat it after interruption to reuse completed day and month
artifacts. The continuous command runs every `FIMRA_PUBLISH_INTERVAL` seconds
(default 300), with one writer per directory. A publication reads a consistent
database snapshot. Migration 49 records affected UTC days in the same
transactions as detection, link and enrichment writes. Late observations
rebuild those days and their months. A changed threshold, mask or confirmed
site list invalidates the cached policy. The publisher refreshes rolling
map windows and their age buckets on every tick.

### State and district assignment

Set `FIMRA_ADMIN_SOURCE_VERSION` in the public env file after loading the
[private administrative reference](../../tools/reference-data/README.md#load-and-activate-on-the-public-stack).
Enrichment assigns each hotspot at the first linked observation's point.
A later preferred observation can move the displayed point while the
administrative assignment remains tied to the first observation.
The worker resolves each hotspot once per version in a set-based query and
stores the result, including empty results, in `fire_map_admin_assignments`.
It backfills in UTC-day batches and revisits days with new detections or
changed links. It calls the private lookup only for missing results.

The publisher reads the cached names and codes. An unset or unavailable
version yields empty fields. An available version finishes its initial
assignment pass before the publisher switches to it. The pinned version
changes the archive policy fingerprint, so daily and monthly files rebuild
once. Later assignments invalidate only their affected days and months.
New detections can briefly have empty fields while their assignment batch
is pending. The existing snapshot stays available during the rebuild.

To add area files to an already configured deployment, reapply the
administrative runtime grants as the database owner and rebuild the publisher
image. Stop the continuous publisher before running the one-shot command
against the existing publication directory, then start it again. The current
administrative version pin and dedicated publisher role supply the area
directory. These files require no database migration.

`freshness.json` includes `enabled_sources` booleans for `firms`,
`noaa_nodd`, `cdse` and `lsasaf`, alongside the existing poll and
archive records. Public Compose mirrors `FIMRA_NOAA_NODD_ENABLED`,
`FIMRA_CDSE_ENABLED` and `FIMRA_LSASAF_ENABLED` from the API configuration.
It passes `FIMRA_FIRMS_ENABLED=true` when the API's FIRMS map key is set.
The publisher receives only the enablement flags. Set the same flags
explicitly when launching the publisher outside Compose.

If the process reports a failure, the previous pointer remains available unless
the new version was already committed. Verify `latest.json` and retry `once`.
Disk pressure can leave reusable artifacts under `.publisher/`. Successful
runs reclaim artifacts and abandoned versions. Use the same POSIX filesystem
for the publication and its hidden work directory, with atomic rename,
hard-link and file-lock support. Use a fresh publication directory when
switching database installations or restoring a database to an earlier point.

### Layout and retention

| Publication path or logical filename | Content |
|---|---|
| `latest.json` | Publication-root-relative URLs, version, generated time, map cutoff and compressed map sizes. The origin sends `max-age=60, stale-while-revalidate=300, stale-if-error=300`. |
| `v/<version>/manifest.json` | Version metadata and a `files` dictionary keyed by logical filename. Each entry has a publication-root-relative `path`, length in `bytes` and `sha256` of the original bytes. |
| `o/<first-two-hex>/<sha256>-<basename>` | Immutable public object. The final filename preserves the extension for HTTP content types, download names and range handling. |
| `downloads.json` | Daily and monthly logical names with byte lengths and checksums. The pointer exposes its URL as `downloads`. Resolve an archive download using its checksum and logical basename. |
| `rights.json` and `freshness.json` | Data terms, attribution, feed status, observation times, delays and known gaps. Both URLs are on the pointer. |
| `hotspots-24h.geojson`, `hotspots-7d.fgb` and `h3-r{3,4,5,6,7,8}.json` | Point and grid products. Use byte ranges against the original FlatGeobuf encoding or GET the full file with gzip. |
| `months/index.json` | Calendar months in India with their hotspots, large fires and `month.json` file. The pointer exposes it as `months`. See [Prepare past months](#prepare-past-months-after-the-live-update). |
| `daily/YYYY-MM-DD/` and `monthly/YYYY-MM/` | Each period has `points.csv`, `points.geoparquet`, `aggregates.csv`, `aggregates.parquet` and `README.txt`. Days and months start at midnight UTC. The pointer's `daily_points` gives the recent UTC-day CSV URLs for map details. |
| `changes.ndjson.gz` | Gzip-compressed newline-delimited point changes from the previous version. Resolve `manifest.changes.file` through `manifest.files`, or use the pointer's `changes` URL. |
| `fire-groups.json` | Tree-cover hotspots of the last 7 days, joined where their satellite pixels touch or lie within 100 m. Each group has its hotspot IDs, times, place, pixel outline and linked fire page. Groups seen in the same place many times carry `steady`. The pointer exposes it as `fire_groups`. |
| `areas/latest.json` | Alias of `latest.json` with the same `areas` and `state_directory` URLs. |
| `areas/index.json` and `areas/states.json` | Area index with cutoff, season dates, path templates and place metadata. The state directory includes tree-cover hotspot counts in period order. |
| `areas/india/summary.json`, `areas/{state,district}/<lgd>/summary.json` | Rolling counts, season-to-date totals, daily bins and leading child areas. |
| `areas/state/<lgd>/districts.json` and `areas/search/<prefix>.json` | District directory for a state and place search shards. A large prefix can have numbered parts. |
| `seasons/<start-year>/summary.json` and `areas/<kind>/<lgd>/seasons/<start-year>.json` | National and per-area monthly bins and comparison counts. Read the national season for coverage dates and comparison windows. |
| `ogc` | Stable landing URL for bounded GIS collections when enabled. The pointer exposes it as `ogc`. |

The site resolves links from `latest.json` relative to the publication
directory. The `map_budget.overview_initial` and `map_budget.points_24h_initial`
flags gate measured gzip sizes at a combined 110,000 bytes. Larger layers
load on demand. The seven-day FlatGeobuf is always on demand.
See the [site data contract](../../apps/site/README.md#files-and-map-display)
for configuration and display behavior.

### Static GIS collections

Connect QGIS or GDAL to `https://data.fimra.cloud/published/ogc`. The
landing page links to the OpenAPI description, collection list and
conformance statement. Each collection provides CC BY 4.0 terms and source
credits from the snapshot rights register. Features are GeoJSON points in
longitude–latitude order. State and district fields contain names and LGD codes.

- `hotspots-24h` and `hotspots-7d` use the Fire Map cutoff and the same
  rolling windows as the map. `hotspots-YYYY-MM-DD` covers a complete UTC
  day. The collection list includes the seven complete days before the
  map cutoff. Each hotspot collection includes at most the newest 1,000 points.
- `fire-events` uses published representative points from the event catalogue
  when event publication is enabled. It includes up to the newest 500 current
  events by last observation time, within the configured event page scope.
- Each page holds up to 250 features. Follow its `next` or `prev` link
  within the same collection revision. `numberMatched` counts the served
  features and `truncated` indicates whether the cap excluded any.
  `/collections/{collectionId}/items/{featureId}` looks up an included
  feature by its public ID.

The static origin serves identical bytes for all query strings on a given
path, including those containing `limit`, `bbox` or `datetime`. The
OpenAPI document omits these parameters and `/conformance` makes no
OGC conformance claims. Part 1 Core requires query evaluation. Choose a
fixed collection and export it for custom spatial or time filtering. In
QGIS, keep paging enabled and clear **Only request features overlapping the
view extent**. For ArcGIS Pro, import the existing 24-hour GeoJSON with
**JSON To Features** or use GDAL to export a selected collection to a
GeoPackage. ArcGIS Pro's live OGC connection requires
server-side extent filtering. [ArcGIS Pro documentation](https://doc.esri.com/en/arcgis-pro/latest/help/data/services/use-ogc-api-services.html)

```sh
ogrinfo -ro -so -al OAPIF:https://data.fimra.cloud/published/ogc
ogr2ogr -f GPKG hotspots.gpkg OAPIF:https://data.fimra.cloud/published/ogc hotspots-24h
```

`FIMRA_PUBLISH_OGC=1` enables these files. Public Compose defaults to
enabled. Standalone publisher invocations default to disabled.
`FIMRA_PUBLISH_OGC_URL` overrides the absolute endpoint used in generated
links for a mirror. Use its HTTP(S) URL ending in `/published/ogc`. Build
and deploy the updated public file server before starting the updated
publisher. The existing Caddy proxy routes cover the new files and keep
their origin cache headers. The publisher switches the live directory
atomically each cycle (normally five minutes). The next successful cycle
after setting `FIMRA_PUBLISH_OGC=0` removes the live entry point.

Make `/published/ogc`, `/published/ogc/*`, `/published/v/*` and
`/published/o/*` eligible for CDN caching and honor the origin's cache
headers. Use a cache key that ignores query strings on the OGC routes,
including immutable page URLs under `/published/v/ogc-*`. Live resources
use a 60-second max age. Pagination links use immutable collection revisions
under `v/`. Unchanged revisions keep their URLs. New revisions reuse
unchanged single-feature files from the `o/` store. Both use the existing
snapshot retention and retirement grace periods. Rollback requires no
database migration.

Keep the period’s `README.txt` with downloaded tables. GeoParquet and Parquet
also carry `notice`, `license`, `license_url` and `credits_url` in their file metadata.

Age buckets use `lt_6h`, `6h_24h`, `1d_3d`, `3d_7d` with inclusive lower
bounds and exclusive upper bounds. H3 JSON contains a `columns` array and
positional `rows`. Aggregate counts are exclusive by preferred source and
tree-cover class. Each H3 resolution sums to the same number. Use only one
resolution when computing totals. Confirmed fixed heat sites remain in counts.
The files contain no boundary geometry or exact coordinates for excluded
observations. The live map shows hotspots on other land in cells about 2.5 km
wide at level 7 and about 1 km wide at level 8. The map card gives the middle
of the cell.

Live feed failures preserve the prior observation and success timestamps. The
delay continues to grow from the original observation time. Healthy sources
continue publishing, and observations from failed feeds remain in the rolling
windows while they are in range. When every live feed has failed and the
underlying records and policy are unchanged, the previous map files and their
original cutoff carry forward. A successful empty poll advances only the
successful poll time. Archive gaps summarize unresolved failed fetch windows.
Cloud and pass coverage are unknown.

The pointer and manifest declare `asset_layout: 1`. The publisher durably
promotes objects and the immutable manifest before swapping the pointer.
Unchanged files keep their URL, including after an idle cycle that publishes
new freshness. The default retention is 12 versions, 1,096 UTC days and 36 UTC
months. Set `FIMRA_PUBLISH_KEEP_VERSIONS`, `FIMRA_PUBLISH_DAILY_DAYS` and
`FIMRA_PUBLISH_MONTHLY_MONTHS` to adjust them. The publisher retains expired
versions for at least another ten minutes. It periodically marks and removes
unreferenced objects after a separate ten-minute grace period. Retained
snapshots and event-feed checkpoints pin their objects. A full policy change
can keep multiple archives until those references expire. Interrupted builds
can reuse completed objects. The initial change file contains all published
points. The API and both Caddy configurations block hidden paths.

### Deploying content-addressed publication

1. Deploy the dual-format site and upgrade the public API and both applicable
   Caddy configurations before enabling the new publisher. Upgrade agency feed
   consumers to a build that understands `o/` observation URLs. Confirm the
   site still loads map, portal and dossier data from the current legacy pointer.
2. Check the CDN rule on the data hostname. It should make `/published/o/*`
   and `/published/v/*` eligible for cache and honor origin cache headers.
   Cloudflare does not cache JSON by default. Keep pointer TTLs governed by
   their origin headers. Validate an object with two GETs through the CDN and
   check `CF-Cache-Status` and `Cache-Control` on the repeat request.
   [Cloudflare cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
3. Stop the continuous publisher and preserve a filesystem backup of the
   publication directory, including its private state and the legacy pointer.
   Build the new publisher and run it once against the existing directory.
   Verify `asset_layout: 1`, follow the manifest and several object URLs, and
   verify that the old pointer still resolves. Restart the continuous
   publisher. The first run creates the stable URLs and reuses cached day and
   month artifacts and the event checkpoint.
4. To let the CDN hold the first files of a version before readers know of
   it, set `FIMRA_PUBLISH_WARM_URL` to the CDN URL ending in `/published/` in
   the private publisher environment. Warming is off by default. When the
   files are written and `latest.json` still names the version before, the
   publisher asks for the area index, states, fire groups, the numbers for
   India, official alerts and their areas, 24-hour points, freshness, the
   forecast index, hotspot events and the fire lists. Files for other pages
   come last, such as the manifest and the briefs. It makes at most three
   requests at a time, leaves out files over 4 MiB and stops after ten
   seconds in all. A failure or a slow answer writes one log line, and the
   version comes out as usual. The step times show it as `warm cache`.
   Cloudflare keeps a copy for each `Origin` header, so the requests name the
   site in `FIMRA_PUBLISH_WARM_ORIGIN`. The public Compose file fills this
   with the first entry of `FIMRA_PUBLIC_CORS_ORIGINS`. Without a site, the
   copies are of no use to a browser on another host.
   This fills only the Cloudflare location nearest to the publisher. The
   first reader near another location still waits for the origin, unless
   Tiered Cache is on.

For rollback, leave the dual-format API and site running. Stop the new
publisher and start the previous publisher against the saved legacy directory
or a fresh publication directory after building a complete legacy snapshot.
Keep the addressed directory available through the pointer cache window when
switching origins so clients with an already cached addressed pointer can
finish their reads. During an in-place rollback, restore the backed-up legacy
publish state and pointer atomically and leave the addressed `o/` and `v/`
files in place through that window. The legacy publisher expects version-local
map and area files in its current snapshot.

### Area and season file contract

Use the `areas` URL from either latest pointer. In addressed snapshots,
resolve logical names through the index's `objects` dictionary or the
root-relative object URL in `file_indexes`. The group is `state`, `search`,
`district-<first two LGD digits>` or `recurrence-<first two LGD digits>`.
Every group is pinned to the same release. Legacy snapshots resolve logical
paths from their version directory. The index's `as_of` is the snapshot's
`map_as_of`, including during a feed outage. Use the pointer's `rights`
URL for credits, terms and the notice.

The directory covers the active administrative reference, including areas with
zero observations. Its only geographic identifiers are names and LGD codes.
State routes use `/places/<state-slug>` and district routes use
`/places/<state-slug>/<district-slug>`. Each slug ends with its LGD code.
`name_hi` is reserved for licensed Hindi names and currently carries null.
`search` maps a prefix to one or more shard paths. Lowercase and normalize
names to ASCII words, then use the first two characters of a word or LGD
code, or the full code if it has one digit. Filter the returned records by
the full query and show the parent state for district matches.

`map_detections` uses the map's deduplicated representative, country mask,
active tree-cover rule and confirmed fixed-heat exclusion. The
`all_land_detections` count applies the same country mask, deduplication and
fixed-heat exclusion across all tree-cover classes, including unclassified
observations. Both counts use the anchor's time and its stored administrative
assignment. India includes detections awaiting assignment and those without a
match. State totals can include detections without a district. Observations
with an assignment can enter at most one state and one district.

Rolling periods use `(as_of - duration, as_of]` for 24 hours and 7 days.
An observed fire day is a distinct Asia/Kolkata calendar date with at least
one `map_detections` observation in the period. For each eligible sensor
family, `frp_by_sensor_family` gives the number of eligible observations, the
number with finite FRP, and the minimum and maximum in megawatts. A family
with zero FRP measurements has null bounds. The top ten rankings use map
detections in each period and contain `[lgd_code, count]` pairs for states
within India or districts within a state.

The season runs from November 1 through June 30 in Asia/Kolkata. Its ID is
the November start year. July through October retain the preceding season
totals while the rolling windows continue. The boundary is defined in
`publication_areas.py`. The area `daily` array contains `[date, values]`
pairs, with zero counts implicit for omitted dates within the series range
declared by the index. The seasonal `monthly` array contains
`[YYYY-MM, values]` pairs. A null bin is outside the available time window.
The latest season also has `weekly` pairs with a zero-based seven-day bin
number from November 1. For every series, `bin_columns` in the index gives
the order of the counts. Live bins can include the partial current day up
to the snapshot cutoff.

Every season has `weekly_comparable`, one NOAA-20 and NOAA-21 tree-cover count
for each seven-day bin. A bin that starts before the archive is null. The
last bin of a running season can be incomplete.

The first season starts partway through the archive's calendar window on
February 1, 2024 at 00:00 UTC. Historic and current season files identify
partial coverage, open poll gaps and unresolved archive windows in national
season metadata. Days without observations may have unknown coverage.
Year-over-year counts use the fixed NOAA-20 and NOAA-21 VIIRS cohort.
Each comparison pairs the same elapsed, completed IST day offsets with the
previous season. It removes offsets outside the archive or overlapping a
known unresolved cohort archive window in either year. A single failed live
poll is reported in coverage because overlapping feeds may still supply that
day. The national season file lists the matched date ranges, with exclusive
ends. The counts are null when there are no comparable dates. Suomi NPP
historical coverage is pending.

The latest pointer has a 5 KB gzip ceiling. The area index and each summary
have a 15 KB ceiling. District
directories use 12 KB, search shards and per-area season files use 20 KB,
and national season files use 24 KB. The publisher stores derived daily
counts under `.publisher/` and rebuilds changed UTC input partitions, whose
observations can affect two IST dates. Unchanged area files share inodes
across retained snapshots. The first release scans the archive using the
active map eligibility and stored assignments. It reuses existing map
downloads and keeps serving the previous snapshot during the scan.

### Download schemas and changes

UTF-8 CSV uses headers, blank nulls and RFC 3339 UTC timestamps. GeoParquet
uses UTC timestamps, typed nulls and a WKB Point column in longitude/latitude
order (OGC:CRS84). Geometry refers to the preferred source's point.

| Point field | Meaning |
|---|---|
| `hotspot_id` | Decimal text identifier rooted in the first linked observation. Stable across enrichment and preferred-record updates. |
| `observed_at` | UTC time of that first record, used for period membership and changes. |
| `longitude`, `latitude`, `geometry` | Decimal degrees. The `geometry` column is present in GeoParquet only. |
| `source`, `product`, `satellite`, `instrument` | Preferred source record. Among records with current enrichment, FIRMS standard processing precedes FIRMS near-real-time data, then other sources. |
| `scan_m`, `track_m`, `brightness_k`, `frp_mw` | Scan and track in metres, brightness temperature in kelvin, fire radiative power in megawatts. |
| `confidence`, `day_night` | Source confidence as text, and `D` or `N` when supplied. |
| `tree_cover_share` | Tree cover (ESA WorldCover 2021), in percent of the footprint. |
| `source_records` | JSON text containing record ID, source, product, satellite and original UTC observation timestamp for each member. |
| `state`, `state_lgd_code`, `district`, `district_lgd_code` | Nullable names and Local Government Directory codes for the first linked observation's point. |

Aggregate tables have `resolution`, `h3_cell` (hexadecimal H3 ID),
`tree_cover_class` (`in_tree_cover`, `outside_tree_cover` or `unclassified`,
where `in_tree_cover` also holds hotspots on recorded forest, and
`outside_tree_cover` holds those at places that are hot all year),
`source` and integer `count`. Daily and monthly tables use levels 3 to 6.
Monthly summaries add up the daily counts. The aggregate Parquet contains H3
identifiers, which readers can expand into their hexagon geometry.

Read changes in manifest order using `changes.previous_version`. Each line
has `op` (`added`, `updated` or `removed`) and either a complete `point`
record or the removed `hotspot_id`. Removal can reflect a new policy or an
observation aging out of all retained downloads. Threshold, reference and
method revisions are also in the manifest. Refresh aggregate tables by
comparing file checksums in consecutive manifests. If a version in the chain
has expired, resync from the current downloads.

Run `make publisher-test` on an owned shared worktree database to test the
publication contract. Run `make publisher-benchmark` on the same stack to seed
and time seven million synthetic observations in a disposable database.

### Synthetic benchmark

The shared stack on the Mac used emulated amd64 PostGIS and an arm64 worker
writing to a host bind mount. The fixture used one clustered source and 10%
tree-cover points across 1,000 days. The first publish took 695.5 seconds
after seeding. A cycle with 100 new observations took 12.4 seconds and an
idle cycle took 10.2 seconds.

| Output | Measured size |
|---|---:|
| 24-hour point GeoJSON | 151 KB raw, 18 KB gzip |
| Resolution 3 overview | 0.7 KB gzip |
| Seven-day point FlatGeobuf | 838 KB |
| Seven-day H3 tables at levels 3 to 6 | 618 KB raw |
| Daily archive, points and summaries | 350 MB |
| Monthly archive, points and summaries | 214 MB |
| Initial and 100-observation change files | 25.6 MB and 418 bytes |
| Disk allocated after three versions, including the build cache | 659 MB |

Staging sizes depend on season, geography, source mix and the classified
share. Read `map_budget` from staging's `latest.json` after its initial
publish to see the actual first-load layer sizes.

## Authoritative fire event ledger

`public-fire-events` reads the committed link checkpoints under the
`events` profile. A group seals when its VIIRS clusters are sealed,
link and coarse checkpoints are current across the group's replay
window, and four hours have passed since its latest linked observation.
Durable IDs use the UTC year of first allocation and an opaque token.
Later observations can change the first-seen date and primary LGD names
and codes. Primary location comes from the earliest VIIRS cluster with
an admin assignment.

The worker reconciles whole affected sets using shared canonical VIIRS
observations, including provider aliases. The largest part of a split
keeps the old ID, with ties broken by current VIIRS count and group key.
The oldest first-seen ID survives a merge, with ties broken by prior
VIIRS count and ID. Ambiguous link candidates stay provisional. Merged
IDs remain as tombstones and resolve through later merges. Lineage
connects specific revisions in increasing sequence order.

Each revision records changed fields, a reason and the input watermark.
When only the passes since the last sighting have changed, the worker adds
one `coverage` revision and then refreshes that revision in place as later
passes go over. A refresh gives it a new sequence and recorded time and
leaves its footprint, pass metrics and weather alone. Revisions that record
a change to the fire itself never change.
A database transaction commits membership, revisions, lineage and the
queue checkpoint together. It also provides the ordered revision
sequence for consumers. The worker loads orbit candidates in one query
and writes ledger rows in bulk per batch. It inserts each new event once
and skips unchanged event rows. FRP series stay separate by instrument,
satellite, source and product. The VIIRS union and the clock use VIIRS
membership. Attached coarse observations contribute independent
pass counts and FRP. D2 counts detections with unknown tree cover in the
denominator. Persistent stationary heat is ineligible for fire rankings.

Status uses fresh local VIIRS pass evidence at a point inside the latest
VIIRS cluster. The wordings count opportunities after the delivery grace.
The worker batches granule, detection and FIRMS run lookups. Each detection
lookup uses the time and area of its own pass window. It matches enriched
footprints and falls back to the detection point when a footprint is missing.
The footprint lookup uses a GiST index on footprint and observation time.
The point lookup uses the indexes on each monthly detection partition.
A received pass counts as a sighting only if the event has VIIRS
membership in that pass. Status is refreshed every three hours for seven
days from the last detection and is recomputed when linked evidence is
corrected. Older records without an inventoried pass keep their last
sighting as the latest evidence.

### Upgrade the public data host

Use the `public_compose` function above. Let the running pass-cluster
archive finish and then finish the link archive over the same UTC range.
Deploy this revision and apply the migration. Create the dedicated login
once and set a password interactively.

```sh
public_compose run --rm --build -T public-migrate
public_compose exec public-db psql -X -U fimra_public -d fimra_public
```

```sql
CREATE ROLE fimra_public_events LOGIN;
\password fimra_public_events
\q
```

```sh
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-ledger-grants.sql
```

In the host's private env file, set
`FIMRA_PUBLIC_EVENTS_DATABASE_URL=postgres://fimra_public_events:PASSWORD@public-db:5432/fimra_public?sslmode=disable`.
Use a URL-safe password and the same `FIMRA_FIRE_TRACKING_VERSION` as the
link worker. Use the upstream archive's actual UTC bounds, including its
exclusive end date. The example below assumes the upstream archive spans
2024-01-01 through yesterday UTC.

```sh
archive_from=2024-01-01
archive_to="$(date -u +%F)"
public_compose run --rm --build --no-deps -T public-fire-events \
  python fire_events.py backfill --from "$archive_from" --to "$archive_to"
public_compose run --rm --no-deps -T public-fire-events \
  python fire_events.py validate --from 2026-03-28 --to 2026-03-29
public_compose up -d --build --wait public-fire-events
```

Repeat the backfill command after interruption. Backfill skips groups that
already have an event, including groups processed during an earlier day's drain.
Changes to linked inputs enter the queue when the link worker commits them.
Add `--refresh` to recheck the UTC start dates of groups affected by a late
delivery receipt. Add `--public-only` as well to recheck only the groups that the
public Fire Map can show, which is far less work. The queue retains pending groups
if upstream corrections are still in flight. Validation uses
temporary tables and a single snapshot. It stages linked inputs in both
arrival orders at the same seal boundary, compares IDs, revisions and
lineage, and checks existing IDs against each replay. Inputs that arrive
after that boundary can add revisions to the live ledger.

### Benchmark the event queue

Use a fresh shared worktree database and the Python environment used for
`event-products-test`. The benchmark seeds linked VIIRS groups, seven-day
pass windows for all three VIIRS satellites, NOAA granule receipts, detections
with footprint enrichment, and FIRMS poll and backfill runs. The default
`realistic` shape spreads the groups across the India ingest envelope and
loads fire-season detection density. Use `--shape clustered` for the original
sparse fixture.

The benchmark times the committed drain and counts the expected passes in
the event watermarks. Fixture setup and the merge and split checks run
outside the timed drain. The ledger checksum covers IDs, revisions, summaries,
watermarks including delivery passes, geometries, products, membership and
lineage. It excludes the time each revision was recorded.

```sh
make shared-up
make worktree-db
make event-worker-benchmark PASS_PYTHON=/path/to/python BENCHMARK_FLAGS='--shape realistic --groups 256'
make worktree-db-drop
```

To compare worker versions, use the same generator, shape and group count
on fresh databases. Copy the updated generator into the baseline worker.
Run with `--shape clustered --groups 64` to reproduce the original size.
Add `--expect SHA256` to `BENCHMARK_FLAGS` on later runs to check the
baseline checksum.

These shared-stack runs measured groups per minute.

| Synthetic fixture | Per-pass lookups | Original batch | Indexed batch |
| --- | ---: | ---: | ---: |
| Clustered, 64 groups, 6,398 detections/day | 25 | 181 | 368 |
| Realistic, 256 groups, 51,153 detections/day | 16 | 103 | 303 |

Each fixture produced the same ledger checksum across all three versions
after the drain, merge and split checks.

## GFS weather context for fire events

The `public-fire-weather` worker samples NOAA/NCEP GFS 0.25° data from
[NOAA Open Data Dissemination](https://registry.opendata.aws/noaa-gfs-bdp-pds/).
Use the wording “Modelled weather near the detection. Each grid cell is
about 25 km wide. Wind can vary within the cell.” Weather describes the
conditions around the detection. The worker stores context for later use
in the fire dossier.

- Pass locations use the bounding-box centre of each VIIRS pass footprint.
  The worker samples the lower and upper hourly model grids. It checks up
  to 24 hours of lead and picks the shortest usable lead for each hour,
  using the later of the GRIB2 and sidecar S3 Last-Modified times as the
  availability cutoff. Both objects must have been available by the pass
  time. This applies to live processing and backfill. The upper hour can
  be a forecast available before the pass. At an exact hour one grid is
  sufficient. A missing endpoint leaves the sample unavailable.
- Bilinear interpolation samples the east and north wind components. The
  worker interpolates the same components between valid hours before
  calculating speed and the clockwise arc of true bearings the wind
  comes from. Speeds below 0.1 m/s contribute to speed ranges only.
- Rain totals use the latest pass location and the last whole UTC hour
  at or before the pass. The worker uses the shortest GFS precipitation
  accumulation that covers each part of the window. It subtracts totals
  only within one cycle and one accumulation period. A missing interval
  leaves the window total null.
- `fire_event_weather` joins to the ledger at `(event_id, revision)`.
  `summary` includes both pass and sample counts. `provenance.sources`
  includes cycle, valid time, lead, analysis or forecast, S3 availability
  and ETag. The pass and rain records reference that zero-based array.
  Each rain period records the start lead of the accumulation and the
  source at its end, with the source subtracted when needed.
- The worker uses anonymous HTTPS, reads the `.idx` sidecar and fetches
  only the required GRIB2 byte ranges. It decodes with the geo-worker
  image's GDAL GRIB driver. A 512 MiB LRU cache in the `public-gfs-cache`
  volume holds cropped India grids (67–98°E, 6–38°N) and object metadata.
  PostGIS holds only the event summaries and provenance.

### Upgrade the public data host

Use the `public_compose` function above. Finish the upstream pass products
backfill for the dates to be sampled. Apply the migrations including 00062
in order and create the dedicated login once.

```sh
public_compose run --rm --build -T public-migrate
public_compose exec public-db psql -X -U fimra_public -d fimra_public
```

```sql
CREATE ROLE fimra_public_weather LOGIN;
\password fimra_public_weather
\q
```

```sh
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-weather-grants.sql
```

Set `FIMRA_PUBLIC_WEATHER_DATABASE_URL=postgres://fimra_public_weather:PASSWORD@public-db:5432/fimra_public?sslmode=disable`
in the host's private env file. Use a URL-safe password. The live worker
checks today and the four preceding UTC dates. To fill the rest of the
NODD window, run the backfill with the weather service stopped. The dates
below request all retained UTC dates including today. Adjust them to the
available pass products as needed. A missing early cycle or incomplete rain
window can leave some fields null near the retention boundary.

```sh
public_compose stop public-fire-weather
weather_from="$(python3 -c 'from datetime import UTC, datetime, timedelta; print(datetime.now(UTC).date() - timedelta(days=29))')"
weather_to="$(python3 -c 'from datetime import UTC, datetime, timedelta; print(datetime.now(UTC).date() + timedelta(days=1))')"
public_compose run --rm --build --no-deps -T public-fire-weather \
  python fire_event_weather.py backfill --event-scope season-large \
  --from "$weather_from" --to "$weather_to"
public_compose up -d --build --wait public-fire-weather
```

Repeat the backfill after an interruption. Stored revisions are skipped
and the command rejects date ranges outside the trailing 30 UTC dates.
Both weather backfills default to the public publisher's `FIMRA_PUBLISH_EVENT_SCOPE`.
With `season-large`, they use the current season at job start and the event's
current revision to select large fires of any age and fires last seen in
that season. They sample all matching revisions in the requested UTC window,
including superseded revisions of eligible events. Use `--event-scope all` for
a full replay. Apply the updated weather grants before running a scoped replay.
The live watchers still sample all revisions in their rolling windows. A fire
that grows into the large tier with new observations gets weather on its new
revision through the live path. For late archive additions or revisions whose
passes fall outside those windows, rerun the applicable scoped backfill.

Use `make event-weather-test` after `make worktree-db` for the synthetic
GRIB2 and ledger integration checks. For a direct NODD smoke test use an
empty cache and a recent cycle whose first eight forecast files are online.

```sh
public_compose run --rm --no-deps -T public-fire-weather \
  python fire_event_weather.py --cache /tmp/gfs-smoke smoke --cycle "$gfs_cycle_utc"
```

Set `gfs_cycle_utc` to the ISO 8601 time of a recent 00, 06, 12 or 18 UTC
cycle. The command reports the total sidecar and GRIB response-body bytes
for f000–f007.

## ERA5-Land weather for archive events

The optional `public-fire-era5-weather` service uses hourly ERA5-Land data
from the Copernicus Climate Data Store (CDS) under CC BY 4.0. It uses the
same pass footprint centres, enclosing UTC hours and 24- and 72-hour rain
windows as GFS. The worker bilinearly
samples the 0.1° grid. It derives relative humidity from 2 m temperature
and dewpoint at each hour, then interpolates humidity and the east and north
wind components in time. A masked land grid point can leave a sample
unavailable. [ERA5-Land dataset](https://doi.org/10.24381/cds.e2161bac)

ERA5-Land accumulates precipitation from 00 UTC.
The field valid at 00 UTC is the previous day's full total. The worker
differences the necessary accumulations within each day and sums the
segments that cover each rain window. It samples the windows at the latest
pass centre and ends them at the last whole UTC hour at or before that pass.
[ERA5-Land data documentation](https://confluence.ecmwf.int/pages/viewpage.action?pageId=501029136)

The worker stores summaries and the upstream GRIB release for each input
field. Release 0001 is consolidated ERA5-Land. Release 0005 is the early
ERA5-Land-T release. The event publisher uses one source per dossier.
It prefers ERA5-Land when it has usable weather and uses GFS while the
reanalysis is pending or where the land grid has no usable values. It
writes a new immutable dossier object when weather arrives, using the same
event revision. A later upstream release leaves already sampled revisions
stable.

Each backfill date refers to the latest VIIRS pass of a revision. The worker
samples all passes in that revision, even if some precede the range. It
uses UTC dates and an exclusive end. It reads each month through a held
database cursor, which releases its transaction before waiting on CDS. It
commits batches of up to 16,384 passes without splitting revisions. Rerun the
same command to resume. If an individual revision exceeds the pass cap, the
job reports its ID and stops with that revision pending.
Already sampled revisions are skipped. The live service checks a rolling
30-day window of archive-eligible passes every six hours. It allows about
five days for CDS data to arrive. Rerun a date-range backfill when upstream
archive passes are added beyond that window.

### Requests and storage

The service submits one job at a time. It assumes a CDS limit of 12,000
fields per request and caps its requests at 1,000 fields. A field is one
variable at one valid hour. The worker groups dates with the same needed hours by calendar
month. It requests four surface variables together and precipitation
separately, since rain needs fewer hours. Each job reads the India crop
(67–98°E, 6–38°N). [CDS request limit](https://forum.ecmwf.int/t/request-too-large-item-limit-for-era5-land-data/1488/5)

The 1 GiB container uses a disk-backed `public-era5-scratch` volume for GRIB
downloads. Allow up to 512 MiB of scratch space. One temporary GRIB file
and one decoded grid are needed at a time, and point samples are kept only
for the current batch. Busy months can require the same field in multiple
batches. PostGIS stores the resulting event summaries and provenance.

### Upgrade and backfill on the public data host

Accept the dataset terms in the CDS account. Put its personal access token in a private file that
the container can read. Set `FIMRA_CDS_API_KEY_FILE` in the host's private
env file to the absolute path. Keep the dedicated weather database URL
from the GFS setup above. Complete the pass products for the dates you
want to sample. [CDS dataset terms](https://cds.climate.copernicus.eu/datasets/reanalysis-era5-land?tab=download)

Deploy the matching public site build before the archive backfill so the
dossiers can show the ERA5-Land source and credit.

Use the existing `public_compose` command with
`-f deploy/compose/compose.public-era5.yml` added after the public data
overlay. Preserve any other overlays already in use.

```sh
public_compose run --rm --build -T public-migrate
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-weather-grants.sql
public_compose up -d --build --wait public-fire-weather public-publisher
public_compose stop public-fire-era5-weather
public_compose run --rm --build --no-deps -T public-fire-era5-weather \
  python fire_event_era5_weather.py backfill --event-scope season-large --from "$archive_from" \
  --to "$(date -u +%F)"
public_compose up -d --wait public-fire-era5-weather
```

The command clips the requested end to the expected CDS availability.
If CDS has yet to release a requested hour, rerun the backfill after it
becomes available. The synthetic GFS and ERA5-Land tests run together with
`make event-weather-test`.

## Fire event pass products

The `public-fire-events` worker under the `events` profile commits the
products with the ledger revision. The publisher joins both product tables
on `(event_id, revision)`. Use the matching revision when reading from
`fire_event_current` or replaying a revision. Only events with current
VIIRS membership have products. The first backfill fills the current
revision of each existing event. Older revisions from before migration
00060 lack these products.

- `fire_event_pass_metrics` holds the full VIIRS footprint union, including
  holes, for each satellite pass. The time is the earliest cluster
  acquisition in that pass. The stored area is WGS 84 spheroidal square
  metres. The geometry represents observed hotspot pixels. MODIS, SLSTR
  and SEVIRI contribute only to the FRP series.
- `fire_event_products.progression` holds `reason` and `steps`. A step
  identifies its two passes and UTC times, the new footprint area, an
  eight-point compass sector, a clockwise true-bearing interval and an
  apparent rate range in km/day. A bearing range can cross 0°. Rate measures
  the apparent progression of satellite detections over the interval.
- `fire_event_products.frp_by_sensor` keeps separate series by instrument,
  spacecraft, source and product. Each has max and median MW, sample counts
  and per-pass stats with a sum of available MW where supported. Ledger
  membership selects one canonical observation per physical pixel. Provider
  record keys remove retries within each series; equal values from different
  pixels still count. NASA FIRMS VIIRS and NOAA VIIRS already apportion one
  M13 retrieval across the associated I-band pixels. Missing values and
  VIIRS zero retrievals contribute to the missing count. Sums represent the
  available sample. [NASA VIIRS user guide](https://earthdata.nasa.gov/s3fs-public/2024-07/VIIRS_C2_AF-375m_User_Guide_1.0.pdf#page=8) · [NOAA VIIRS algorithm, §2.3.2.10](https://www.star.nesdis.noaa.gov/atmospheric-composition-training/documents/VIIRS_AF_Iband_ATBD.pdf#page=19)
- `fire_event_products.coverage` keeps separate `delivered_no_detection`
  and `missed_or_not_delivered` counts, with the wording objects
  `not_seen` and `no_data` when the respective count is positive. It uses
  fresh local VIIRS expectations after the last sighting and delivery grace,
  up to the ledger's seven-day horizon. Cloud status is unknown.
  `not_seen_passes` lists each pass in the first count as a pair, its UTC
  time over the fire to the minute and the satellite. Passes without
  delivered data are left out of the list.
  `beside_passes` lists the passes with a VIIRS hotspot within the linking
  distance of the fire that did not join it, for example because two fires
  were equally possible. They never count as passes without a hotspot, and
  the status then reads `Hotspots beside this fire in the last pass`. The
  field is absent when there are none.

Progression uses the earliest daytime VIIRS pass in the local solar
afternoon on each UTC date. It requires at least three comparable passes
for a large fire. The algorithm subtracts the union of every earlier
VIIRS footprint from the later pass. It measures outward from the nearest
earlier footprint edge in the calibrated metric projection and uses true
bearings at the advancing edge. One measured pixel width sets the rate
uncertainty. Progression is suppressed when new area is below four
nominal VIIRS pixels, displacement is within one pixel, scan dimensions
are unknown or exceed 600 m, bearings span more than 90°, or the daily
sequence has a gap. A skipped UTC date, a gap over 36 hours, or a fresh
local afternoon pass from a comparison spacecraft that missed delivery
grace qualifies as a gap. These are conservative starting thresholds.

### Upgrade the public data host

Use the `public_compose` function above after the event ledger is deployed.
Keep its existing `FIMRA_PUBLIC_EVENTS_DATABASE_URL` and tracking version.
Apply migration 00060 and grant access to the existing worker and publisher
roles. Use the event ledger archive's actual UTC start and exclusive end.

```sh
public_compose run --rm --build -T public-migrate
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-products-grants.sql

archive_from=2024-01-01
archive_to="$(date -u +%F)"
public_compose run --rm --build --no-deps -T public-fire-events \
  python fire_events.py backfill --products-only --from "$archive_from" --to "$archive_to"
public_compose up -d --build --wait public-fire-events
```

Repeat the backfill after an interruption. A current revision with stored
products skips the backfill queue. The worker creates a new revision when
a later correction changes the products.

### Rehearse and prune old coverage revisions

Use `prune_fire_coverage.py` for one-off maintenance after migration 00090.
With `FIMRA_SHARED=1`, run `make worktree-db` and
`make coverage-pruning-test` for the synthetic PostgreSQL rehearsal. For an
archive rehearsal, point `FIMRA_DATABASE_URL` at a separate restored copy.
Compare the event dossiers, recent listing and feed before and after apply,
then restore and compare the event tables.

Use the exclusive timestamp cutoff for `--before`. Set `--below-sequence` at
or below all applicable limits. Use the `floor` and the `cursor` plus one from
`events/changes/latest.json`, and the latest catalogue's `deferred_sequence`
when present. Pass `--publication-root` for each publication directory serving
the ledger. The script protects current and pending sequences in the latest
snapshot's catalogue, the feed's catalogue, and the retained checkpoint
catalogues. Use fresh publication directories when starting or resuming a
run. A synthetic database without a publisher can omit the directory.

```sh
cd services/geo-worker
python prune_fire_coverage.py --before "$cutoff" --below-sequence "$sequence_cutoff" \
  --publication-root "$published_root"
python prune_fire_coverage.py --apply --before "$cutoff" --below-sequence "$sequence_cutoff" \
  --publication-root "$published_root" --max-records 1000 --pause-seconds 1 \
  --undo-file "$undo" --stop-file "$stop_file" --health-url "$health_url" --health-timeout 0.5
python prune_fire_coverage.py --restore "$undo"
```

The default dry run reports eligible rows and estimated column bytes, excluding
indexes and storage overhead. `history_kept` counts otherwise eligible rows
saved by the latest-six rule. With publication directories supplied,
`history_kept_without_page` reports how many of these are for fires absent from
the current catalogues.

Before an approved run, confirm the backup and rehearse writing and restoring
the undo file on the intended filesystem. Use a private location with space
for the archive and enough database space to restore. Start with the bounded
apply above, check publication freshness and the sampled pages, and work
outside weather arrival and backfill windows. The stop file and the health
check stop the script between transactions. Resume with the printed
`--after-event-id` value and a new undo path. An empty checkpoint starts at
the beginning. Locked fires leave the checkpoint before the first skipped
fire, so resuming also revisits them. Plain `VACUUM` makes freed space
available for reuse within PostgreSQL.

Every committed batch has a flushed undo frame. Restore accepts an archive
that contains a batch rolled back after the file write, and verifies rows
that are already present. Restore into the pruned database or a matching
copy with the same schema and identity generator state. Inserts create normal
publication markers. Any database session can set the custom parameter used
during apply. Skipping a marker still requires DELETE privilege on a marked
child table, which the routine service roles lack. The setting applies to
those deletes only, and foreign keys stay active.

## Static fire event catalogue

The publisher reads the committed ledger in the same read-only transaction as
the hotspot snapshot. With `FIMRA_PUBLISH_EVENTS=1`, both
`/published/events/latest.json` and `/published/latest.json` resolve to the same
checkpoint. The checkpoint's `events` object has a schema version and
publication-root-relative paths for the ID index, map listing and home listing.
The top-level `rights` path pins the credits for that checkpoint.
`rights.json` lists the source IDs for this product under `datasets.fire_events`.
For Sentinel-3 metrics, the credit uses the possible acquisition years within
the VIIRS observation window extended by one day at either end.

Keep one checkpoint throughout a lookup.

1. Decode the base32 token after `IN-YYYY-` in the ledger ID as 16 bytes and
   express it as lowercase hex. Fetch the `events.id_index` JSON and choose
   the object in its `prefixes` dictionary for the first two digits. When
   that object also has `prefixes`, consume the next two digits and repeat.
   A missing branch has no public dossier. In a legacy checkpoint,
   `id_index` ends in a slash. Read `<id_index>/<prefix>.json` using two hex
   digits, or four if `events.id_split_prefixes` lists the two-digit prefix.
   If a legacy shard has `"split":true`, append two more digits and read again.
2. In the leaf shard, look up the full ID in `ids`. Read
   `v/<returned hash>/events/<id>/summary.json`. A missing entry has no public
   dossier in this checkpoint. A merged record has `kind: "merged"` and a
   `survivor` ID. Look up that ID using the same checkpoint. The index resolves
   each eligible alias directly to the final eligible survivor.
   When the leaf's optional `weather` list includes the full ID, the dossier
   can request `weather.json` from the same object alongside the summary.
3. A record with `kind: "event"` has the published ledger revision and reason,
   tracking version, tier, pass status, first and last VIIRS times, VIIRS
   counts, tree-cover share, and nullable state and district names and LGD
   codes. FRP values are in MW, grouped by instrument, satellite, provider and
   product. The published tree-cover share is the fraction of canonical VIIRS
   detections at or above the calibrated threshold. Unknowns count in the
   denominator. The optional `footprint.file` resolves beside the summary.
   The versioned `dossier` object carries up to 24 recent VIIRS passes and
   23 KB of inline outlines, 48 pass FRP rows, 12 progression comparisons and
   six revisions. The summary is capped at 60 KB before compression. Context
   uses the configured raster version and weights WorldCover fractions by
   footprint area, including footprints sampled again on later passes. A
   missing optional field means the publisher had no in-scope data for it.
   First-pass distance to a reviewed heat site is published as a band. The
   publisher advertises a bounded sibling `weather.json` with `dossier.weather_file`.

The public event catalogue requires at least half of an event's VIIRS
detections to meet the threshold. Footprints touching confirmed fixed-heat
cells are excluded. Other eligible stationary-heat records have their own
tier, available by ID only. The hotspot aggregates retain their own counting
rules. Event outlines use the ledger's
VIIRS footprints, clipped to the same Natural Earth country mask as the
hotspot publisher. They are simplified in metres, rounded to five decimal
places and capped at 35 KB before compression. Very fragmented outlines can
contain only the largest observed pieces, marked `partial`. Geometry that
cannot fit within the cap is omitted. The geometry is an observed hotspot
footprint.

The map listing covers sightings, tracked fires and large fires last seen
within seven days. The home listing covers tracked and large fires over the same
window. Each is ordered by last sighting, then ID. The `activity` field marks
an event as `recently_observed` for 24 hours, while `status_key` and
`status_count` carry pass evidence. The map listing caps at 128 entries or
24 KB and the home listing at 24 entries or 6 KB before compression. Use the
list for the requested view on first load and fetch the dossier and footprint
on demand. Under the public scope, ID lookup also covers eligible large fires
from earlier seasons.

The publisher promotes the content-addressed objects before replacing the
checkpoint. Retained snapshots pin the catalogues and every immutable object
they reference, using the same `FIMRA_PUBLISH_KEEP_VERSIONS` window as hotspot
snapshots plus the retirement grace period. Each branch and leaf keeps its
URL while its bytes stay the same. Current eligible revisions and merge
aliases stay reachable while the catalogue is live. If a client has an expired checkpoint and a referenced
file returns 404, fetch the latest checkpoint and retry the lookup. Use origin
and CDN removal for an exposure correction where old immutable URLs must be
withdrawn sooner.

`FIMRA_PUBLISH_EVENTS_PER_CYCLE` caps the number of new or stale dossiers and
merge redirects processed in a publish cycle (default `20000`). Without optical
crops, the publisher prioritises recently observed events. With crops enabled,
it keeps large fires first in last-observed order. Existing dossiers remain
available until they are refreshed or withdrawn. New dossiers become visible
as they are published. The map and home listings use the published dossiers.
The sequenced feed holds its cursor behind deferred revisions and uses the
same per-cycle cap for catch-up. The Atom feed and the other map products
continue to update.

To rebuild after changing `FIMRA_CONTEXT_REFERENCE_VERSION` or
`FIMRA_FIRE_SETTLEMENT_BANDS`, update `.env.public` and recreate
`public-publisher`. Watch `public_compose logs -f public-publisher` for
`Event rebuild: N of M current` after each successful cycle. First publication
also uses this limit. Keep the publication directory so the catalogue can
resume across restarts. Adjust the limit to trade off per-cycle work and
rebuild duration.

### Deploying the event page scope

`FIMRA_PUBLISH_EVENT_SCOPE=season-large` is the public Compose default. It
keeps a page for every eligible `large` event and for other eligible events
last seen on or after the current season's November 1 midnight in Asia/Kolkata.
July through October use the preceding November as the start. The map, place
and season totals, downloads, and recurrence use their existing rules. The
publisher's code default is `all` to preserve the full eligible catalogue for
existing self-hosted deployments that do not set the option.

Deploy the updated agency API where it consumes the change feed, recreate the
publisher with the updated Compose file, then deploy the updated site. This
change requires no new migration or database grants.
Keep the current publication directory. The first cycles check up to
`FIMRA_PUBLISH_EVENTS_PER_CYCLE` saved entries per cycle, remove the ones
outside scope from the index, and continue any existing rebuild. The same
sweep runs at season rollover. Unchanged in-scope dossiers keep their render
tokens and URLs. The regular snapshot and feed retention and pruning reclaim
unreferenced objects. The publisher uses the existing indexes on event IDs,
revisions and change markers for these checks.

To restore the full catalogue, set `FIMRA_PUBLISH_EVENT_SCOPE=all` and recreate
the publisher. It restarts the bounded archive traversal and reuses the
unchanged dossiers still in the catalogue.

### Prune consumed event and context markers

Take a dev database dump before applying migration `00076`. It creates the
retention floor and pruning function and uses the existing writer indexes.
Apply the migration and rerun `deploy/compose/public/event-publisher-grants.sql`
before recreating publishers. Upgrade every publisher on the same database
before enabling cleanup. Older binaries cannot detect expired marker history.

Set `FIMRA_PUBLISH_MARKER_ROOTS=/published` for one directory. If other
publishers share the database, give the publisher doing cleanup read access
to every publication directory and write access to its `.publisher.lock`.
List their container paths in the same setting, separated by colons. Leave
the setting empty until all active and rollback directories are accounted for.

After a successful cycle, the publisher locks those directories and looks
at every retained snapshot, including ones waiting out the retirement grace
period. A legacy event snapshot without a watermark prevents cleanup until
it retires. A directory kept for rollback can continue to pin old markers.
The change feed uses ledger sequences and retained catalogue objects, so its
older feed checkpoints do not pin database markers.

The database removes up to 10,000 rows per marker table per cycle, strictly
below the oldest retained watermark, pending writer ID, or active transaction
boundary, whichever is earliest. The boundary preserves late commits and
the deletion query skips locked marker rows. Autovacuum can reclaim the
deleted space for reuse as the backlog drains. Check publisher logs for
prune counts or errors. An unavailable directory or a lock conflict defers
cleanup to a later cycle.

When a restored catalogue needs history below the recorded floor, the
publisher reports it in the log and rebuilds from the ledger with the usual
per-cycle limit. The change feed starts a new epoch. Older event pages can
take several cycles to return. Restore the paired database backup if you
need to run a publisher binary that predates marker retention.

### Prepare past months after the live update

Set `FIMRA_PUBLISH_MONTHS=1` to give the site a map, counts and large fires for
each calendar month since February 2024. A month here starts at midnight in
India, which is 18:30 UTC of the day before. The files under `monthly/` start at
midnight UTC, so their totals differ.

An update only points to finished months. The publisher builds months after the
new map is public, one at a time, for at most `FIMRA_PUBLISH_MONTHS_SECONDS`
(120) and never into the last minute before the next update. The next update
shows them. Missing months come first, the newest before the older ones. To
stop, set the value back to 0 and recreate the publisher. Finished months stay
in `.publisher/map-months/`, and the work goes on from there.

A month is built again when its days, its large fires or the places change. That
includes late standard data and a new land or steady heat rule, because the
months read the same day files and counts as the live map. The running month is
built at most once an hour.

With this setting the UTC files under `monthly/` are also built after the
update, at most every six hours, and hold full UTC days only. `download_days` in
the index names the last day in a file that still grows.

| File | Content |
|---|---|
| `month.json` | Totals for India, each day and each state, the ten districts with the most hotspots, and links to the files below. `until` holds the time of the newest data in a running month. |
| `dots.png` | One pixel for each place of about 2.4 km with heat. The site draws a small dot there. |
| `boxes.json` and `points.json` | Position, minute and satellite of each hotspot, in one file for each square degree. |
| `state.json` | Totals and days of each district, and the [large fires](#large-fires) last seen in the month, the newest first. Fires without a state are under `none`. |
| `hotspot-counts-YYYY-MM.csv` | Hotspots for each day, state and district. |

The monthly map shows hotspots on other land as totals only.

### Park counts and nearby hotspot history

Both files use the calendar-month publication. Keep
`FIMRA_PUBLISH_MONTHS=1`. Set `FIMRA_PUBLISH_SEEN_BEFORE=1` for the
history grid. For park counts, prepare the private reference with
[park_reference.py](../../tools/reference-data/park_reference.py) and set
`FIMRA_PUBLISH_PARKS_FILE` to the path the publisher can read. In Compose,
add a read-only bind for that one file in the local publisher override.
Leave the path unset to switch park counts off. Set
`FIMRA_PUBLISH_SEEN_BEFORE=0` to switch the history grid off. Recreate the
publisher to apply the settings or load an updated park reference.

The [catalog](../../tools/reference-data/parks.csv) accounts for the 58
reserves on the National Tiger Conservation Authority list and the 106
national parks on the Wildlife Institute of India list. The
`outline_kind` column names the scope used for counts. The `omission`
column explains which places have no usable outline. The scripts take the
installed private administrative inputs, including the crosswalk, as their
`admin-inputs` directory. Keep the Overpass download, the validation report
and the output reference under the private reference root.

```sh
parks() {
  uv run --no-project --with rasterio --with pyshp --with pyproj --with shapely \
    tools/reference-data/park_reference.py tools/reference-data/parks.csv "$@"
}
parks fetch "$REFERENCE/parks/download"
parks build "$ADMIN_INPUTS" "$REFERENCE/parks/parks.json" \
  "$REFERENCE/parks/checks.json" "$REFERENCE"/parks/download/parks-*.json
```

The validator checks closed rings, holes, polygon validity, an area within
25% of the named reference, and overlap with the listed LGD state. A marine
or estuarine park must touch that state, place at least 95% of its area
within 5 km of its coastline or land area, and pass the check for overlap
with other states. Review the report before installing any new download.

The publisher prepares historical months one at a time after the live update,
until the remaining months time budget is used. Park months appear as they become
ready. The first history index has coverage once the finished months have
been processed. A correction to a month replaces only the history squares
whose point files changed. Prepared data carries forward to the next update.
A month whose published points are being revised is left out of coverage until
its new counts are ready.

| Pointer key | Content |
|---|---|
| `parks` | Park names and aliases, kind, scope of the source outline, state and district LGD codes, a point in the park, bounds of the counted area, park area in km², and the object URL for each park. The index carries one cutoff and the month coverage for all parks. |
| `seen_before` | Finished month coverage, first and last month, archive seasons with their completion status, and a dictionary from `west_south` square to object URL. Read the running month separately from the existing month files. |

Each park file contains the counts in `columns` order from the index.
`last_24h` and `last_7d` use the same rolling windows as the map.
`months` uses the published month's point positions and cutoff. Read a
month absent from `month_coverage` as unavailable. `seasons` sums the
available November–June months. `season_to_date` is the current season's
sum through the latest prepared month cutoff. The first two counts are
possible fire hotspots inside the park and up to 10 km outside it. Other
land is an estimate from the centre of each activity cell in the existing
cached days. It is a single total for the counted area and can be null
when the underlying activity is unavailable. The 10 km count uses EPSG:7755.
Only the counted area is drawn in the public file and its edge is
simplified at 300 m. See the rights file for OpenStreetMap attribution
and the ODbL terms.

Each history square gives its southwest corner, the number of evenly
spaced `columns` and `rows`, and its local list of `months`. The
`cells` array has sparse rows of the form
`[cell, month_index, count, month_index, count, ...]`. Cell numbers
count east first, then north, from zero at the southwest corner. Count
from the centre of the roughly 500 m cell. Use only the months named
in the history index, including when a square still holds a superseded
month pending a rebuild. A nearby view reads the squares intersecting
its 5 km search bounds. The grid includes only public hotspot points.

The [tree-cover denominators](../../tools/reference-data/tree-cover-area.csv)
come from WorldCover 2021 class 10 and the same private LGD crosswalk.
`land_km2` is the administrative area measured by the number of
100 m equal-area cells assigned to the district. `tree_cover_km2` is the
sum of the class-10 share of those cells. States sum their coded districts.
The script's private report records district name differences and the area
of excluded features with no LGD code.

```sh
uv run --no-project --with rasterio --with pyshp --with pyproj --with shapely \
  tools/reference-data/tree_cover_area.py "$CONTEXT/worldcover.tif" "$ADMIN_INPUTS" \
  tools/reference-data/tree-cover-area.csv "$REFERENCE/tree-cover-area-checks.json"
```

### Large fires

The ledger calls an event `large` after 3 passes and 8 VIIRS hotspots.
`FIMRA_PUBLISH_LARGE_RULE=1` publishes the rule of the Forest Survey of India
instead: a fire is large when one satellite pass saw 3 or more VIIRS hotspots
close together in it (Technical Information Series 1 no 2, 2019). One cluster of
`fire_pass_clusters` with a `viirs_count` of 3 or more is such a group, because
its footprints lie within 100 m of each other. Hotspots that lie apart, or that
come from different passes, do not add up. MODIS and Sentinel-3 are never in a
cluster. Steady heat and the farmland rule go first.

The label is worked out when the publisher runs. The ledger keeps its own tier,
which the worker still uses for movement, Meteosat and pictures. The publisher
keeps the large fires in `.publisher/large-fires-v1.sqlite3`. It reads the archive
once, day by day after the live updates, and then only the fires that changed. The
reading takes at most half of `FIMRA_PUBLISH_MONTHS_SECONDS`, so that the months of
the public go on.

| Value | Effect |
|---|---|
| `0` | The older rule. The public files are the same as before the setting existed. |
| `prepare` | Read the archive and build the months by the new rule beside the public ones. No public list, page or label changes. |
| `1` | Switch every label in one update, when the list and all months are ready. Before that it works like `prepare`. |

It needs `FIMRA_PUBLISH_EVENTS=1` and `FIMRA_PUBLISH_MONTHS=1`. Rerun
`deploy/compose/public/event-publisher-grants.sql` first, because the publisher
reads three more tables. To switch it on:

1. Set `prepare` and recreate the publisher. The log shows `Large fires: ... days
   and ... changes left` until the list is complete, and then the months.
2. Read the old and new counts. This changes nothing:

   ```sh
   public_compose run --rm --no-deps public-publisher python large_fires_report.py
   ```

3. Set `1` and recreate the publisher. `latest.json` then has `large_rule`, and
   the site takes its words from it.

To count before you set `prepare`, mount an empty folder with `-v` and give it to
`--work`. The report then reads the whole archive for itself.

A fire that loses the label keeps its page. A fire of an earlier season that
becomes large gets no page, so the number of pages does not grow. Its facts are in
the files of its month, and the directory lists only the current season. The
month then has `biggest`, with the 1,000 biggest fires of India, and its fires have
the column `most_in_one_pass` and are in order of size. The change feed starts a
new epoch and does not send a record for each changed label. The Atom feed keeps
its fires and their IDs.

To go back, set `0` and recreate the publisher. The older labels return in the
next update. The older months stay from before the switch, and the running month
follows after its next build.

### List places that are hot all year as steady heat

Mines, steel works, kilns and power stations stay warm for years. The ledger
marks an event as persistent stationary heat only when that event alone has at
least 10 passes within 2.5 km, so a new event on the same site still starts as a
fire. Set `FIMRA_PUBLISH_STEADY_HEAT=1` to use the whole archive as well.

The publisher divides the map into 500 m cells. A cell is steady when all of
these are true of FIRMS VIIRS detections since January 2024:

- The cell itself had heat on at least 5 days.
- The 1.5 km square around it had heat on at least 30 different days.
- Those days fall in at least 12 different months.
- At least one of those months is from July to October, when vegetation rarely
  burns.

An event is steady heat when steady cells cover at least half of its public
footprint. It is then published with the `persistent_stationary_heat` tier. Its
page keeps working, but it leaves the directory, the lists, the OGC events, the
Atom feed and the count of large fires. On the map its group is drawn as steady
heat. This setting does not change hotspot counts. `FIMRA_STEADY_PLACES` does,
as [described above](#recorded-forest-and-places-that-are-hot-all-year). The
ledger is not changed either, so setting the variable back to `0` restores the earlier tiers at the next publication.

The publisher keeps the cells in `.publisher/steady-heat.json`. It rebuilds the
file from complete months when a new UTC month starts. A changed file renders
every event page again and starts a new change-feed epoch, so agencies read a
new checkpoint about once a month.

### Enable GHSL settlement bands

1. Build the immutable v2 context reference with the GHSL mask and keep the
   earlier reference available. Follow the [reference build instructions](../../tools/reference-data/README.md).
2. Apply the migrations and the updated `deploy/compose/public/admin-runtime-grants.sql`.
   Set `FIMRA_CONTEXT_REFERENCE_VERSION` to the built v2 manifest version
   with `FIMRA_FIRE_SETTLEMENT_BANDS=0`. Recreate the enrichment service so
   its watcher starts sampling new and revised footprints for v2.
3. Backfill historical footprints of current in-scope event members.

   ```sh
   public_compose run --rm --no-deps -T public-enrichment \
     python detection_enrichment.py --batch-size 500 context --event-scope season-large
   ```

4. When the backfill finishes and the settlement wording is cleared, set
   `FIMRA_FIRE_SETTLEMENT_BANDS=1` and recreate the publisher with the same
   v2 reference version. Its bounded catalogue rebuild publishes the bands
   with their source credit.

Repeat the scoped context backfill after archive imports or scope promotions
to fill older, unchanged member footprints. The live footprint queue covers
new and changed footprints. Bands require coverage for all canonical
members, so incomplete events omit the band until their context is filled.
Use `context --event-scope all` when sampling every historical footprint
for a reference version.

### Enable on the public data host

Complete and validate the authoritative event ledger using the runbook above.
Use the existing dedicated `fimra_public_publisher` login and
`FIMRA_PUBLIC_PUBLISHER_DATABASE_URL` from the administrative publication
setup. The new grants give it read access to the ledger fields used by this
publisher. Apply migration `00076` before updating those grants.

Run these commands from the deployment checkout after deploying the merged code.

```sh
public_compose() {
  docker compose -p open-fimra-public --env-file .env.public \
    -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
    --profile publishing "$@"
}
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/event-publisher-grants.sql
public_compose build public-publisher
```

Set `FIMRA_PUBLISH_EVENTS=1` in the host's private `.env.public`. For terrain and
land cover, use the version already sampled in `FIMRA_CONTEXT_REFERENCE_VERSION`
and apply the existing `admin-runtime-grants.sql` if its context grant is missing. Stop the
continuous publisher before running a one-shot publication.

```sh
public_compose stop public-publisher
public_compose run --rm --no-deps -T public-publisher python publish_fire_map.py once
public_compose up -d --no-deps --force-recreate public-publisher
data=https://data.fimra.cloud/published
event_checkpoint=$(curl -fsS "$data/events/latest.json")
printf '%s\n' "$event_checkpoint" | jq -e '.events'
rights_path=$(printf '%s\n' "$event_checkpoint" | jq -er '.rights')
curl -fsS "$data/$rights_path" | jq -e '.datasets.fire_events'
map_listing=$(printf '%s\n' "$event_checkpoint" | jq -er '.events.listing')
curl -fsS "$data/$map_listing" | jq -e '.items | length'
```

Get the owner's D5 legal approval for the dossier wording before enabling
the [site build flag](../../apps/site/README.md#configuration).
To turn off catalogue publication, set
`FIMRA_PUBLISH_EVENTS=0` and recreate `public-publisher`. The next successful
cycle removes the event checkpoint path. Retained versions age out on the
normal schedule.

### Event change feed

Poll `/published/events/changes/latest.json` for machine updates. All JSON
files and NDJSON records have `schema_version: 1`. File references resolve
from `/published/`, except the batch's `data` file, which sits beside its
`batch.json`. `cursor`, `floor`, `after`, `through` and record `sequence`
are decimal strings. Compare them as integers without rounding. Cursors
combine the pointer's `epoch` and the last applied ledger sequence.

1. A new client, an older epoch, or a saved sequence below `floor` starts
   from the last entry of `checkpoints`. The immutable checkpoint contains
   the `epoch`, the ledger `cursor`, and the complete public `id_index`.
   Follow or enumerate the shards as described above. Apply this snapshot,
   including its merge aliases. A full checkpoint replaces local state. The
   first publication establishes a checkpoint from the current catalogue.
   Further checkpoints normally appear on the first successful cycle of each
   UTC day.
2. With an in-range sequence, start at `head`. Read each immutable
   `batch.json` and its gzip NDJSON when `through` is greater than your
   sequence. Follow `previous` until `after` is at or below your sequence.
   A null `head` means there are no retained batches for the epoch.
3. Apply the collected batches oldest first and skip any record at or below
   your saved sequence. Each file holds up to 512 records sorted by sequence.
   Gaps are normal and include changes to private events. Use the sequence
   to deduplicate, and skip a record whose revision is older than the one
   stored for that ID. A `coverage` revision can arrive again with the same
   number and a higher sequence. Apply it over the stored one. Save the
   pointer's `cursor` once all records have been applied.

Each record carries the ID, revision, ledger reason, recorded time, source
IDs, tracking and algorithm versions, and an immutable detail URL. The
`summary` contains tier, pass status, first and last observation times,
VIIRS count, tree-cover share, and available state and district labels and
LGD codes. Split records can link to public `successors`. A merge sets
`tombstone` to `merged` and gives the `merged_into` ID. Follow subsequent
merges or resolve the ID using the current catalogue. A `withdrawn`
tombstone removes the event from local state. Tombstones have a null
`summary`. The public feed covers revisions of events known to the public
catalogue, including eligible intermediate revisions and visibility
changes. The original ledger reasons are `initial`, `late_data`, `merge`,
`split`, `correction` and `coverage`.

Leaving the event page scope produces no feed record and keeps the same feed
epoch. The checkpoint sets `scope_limited: true` when it covers a scoped
catalogue. Clients apply records present in that checkpoint and keep their
existing records for omitted IDs. New clients start with the pages available
in the latest checkpoint. An explicit ledger tombstone still applies.
During a scope sweep the feed keeps the latest retained daily checkpoint and
continues serving ledger changes. Once the sweep completes, daily checkpoints
reflect the scoped catalogue. Events that enter scope through a new eligible
revision appear in the feed as ordinary ledger updates.

Batches, daily checkpoints and their referenced files are retained for at
least 30 days, independently of map snapshots. On a missing immutable
file, fetch the latest pointer and try again. A change to the publication
mask or confirmed fixed-heat cells creates a new epoch and a fresh
checkpoint. The same checkpoint recovery applies after a ledger rewind
or a publication restore without the previous feed state.

Subscribe to `/published/events/changes/summary.atom` for up to 20 newly
notable fires recorded and observed in the past seven days. The catalogue's
tree-cover and fixed-heat checks apply. Each fire keeps the same Atom ID,
including when additional observations arrive. Each entry links to the fire's
public page, with the published JSON event record as a related link.

For an existing event catalogue, reapply the updated
`event-publisher-grants.sql` using the command above before restarting the
publisher. Keep `FIMRA_PUBLISH_EVENTS=1`. Rebuild and recreate
`public-publisher` and `public-api` to serve the feed and its Atom media
type. The next successful cycle creates the first checkpoint. Check both
feed URLs on the data host. Disabling the flag removes both entry points
and preserves the last feed state for a future re-enable.

Run `make publisher-test` with an owned shared worktree database to check the
static lookup, policy and checkpoint recovery, and to print raw and gzip sizes
for the synthetic event fixture.

When the [farmland rule](#heat-mostly-on-farmland) goes on or off, the feed
starts a new epoch. Its checkpoint has a `withdrawn` record for each moved fire.
Later, a fire can move or come back without a new revision. Its record then uses
a sequence number that no other record of the feed has, so numbers still rise.
The record waits for the next cycle when no number is free.

### Agency pull files

The Fire Map snapshot pointer at `/published/latest.json` includes
`agency_observations` when event publication is enabled. Its immutable gzip
NDJSON contains the previous 24 hours of published point observations. Each
row carries schema version 1, the original source and product, the connector's
`source_key`, and the point's own coordinates and observation time. With
place names loaded, a row also has the hotspot's `state_lgd_code` and
`district_lgd_code`. Agencies that list their units by district route by them.
Each contributing point must meet the current tree-cover and country-mask rules.
Groups touching confirmed fixed-heat sites stay excluded.

The daily event checkpoint includes `agency_events`, a gzip NDJSON file
beside `checkpoint.json`. It contains current event revisions and public
merge aliases. It carries the fields needed to initialise a reader. The checkpoint cursor
supplies the sequence for the file. Current change records and
checkpoint entries can carry an `association` object with a representative
point and the original keys of eligible members inside the published outline.
Historical changes can omit that object. A retired ID can list published
successors. The event change pointer gives the browser dossier URL in
`dossier`. Add the event ID as its `id` query parameter. The catalogue and
change feed follow the configured event page scope.

Keep `FIMRA_PUBLISH_EVENTS=1` in the private Compose env file. From the
deployment checkout, use the `public_compose` function above.

```sh
public_compose build public-migrate public-fire-events public-publisher
public_compose run --rm --no-deps public-migrate
public_compose up -d --no-deps --force-recreate public-fire-events public-publisher
```

The publisher uses its existing event and point read grants. Its next
successful cycle publishes a new event epoch and checkpoint. Check that the
snapshot has `agency_observations` and the latest event checkpoint has
`agency_events`.

### Satellite pictures of large fires

Set `FIMRA_FIRE_IMAGERY_CROPS=1` alongside `FIMRA_PUBLISH_EVENTS=1` in the
public data host's private Compose environment, then rebuild and recreate
`public-publisher`. The existing publication mount and data origin serve the
files. There is no database migration or grant change. Set the
`FIRE_IMAGERY_CROPS` repository variable to `1` for a Pages build with
`FIRE_DOSSIER=1`. A local site build uses `PUBLIC_FIRE_IMAGERY_CROPS=1`. Both
flags default to off.

The publisher looks for Sentinel-2 pictures of each current large fire:

| Period | Scenes it considers | First choice |
|---|---|---|
| Before | From 45 days to 12 hours before the first detection | The latest |
| During | From the first detection to 3 hours after the last one | The latest |
| After | From 3 hours to 45 days after the last detection | The earliest |

It reads up to four scenes for a period in one turn and stops at a clear one.
The score is the clear share of the picture from the scene classes, lowered for
haze. Haze is measured from the darkest blue pixels, because the scene classes
often miss it. A score of at least 0.7 is needed before and after a fire, and 0.4
during a fire, when smoke is part of the picture. Later turns read the next
scenes. A picture is replaced when a clearer scene is found, or during a fire
when a newer one is.

New scenes usually appear in the catalogue within a day. The publisher checks a
fire again after 6 hours for its first 10 days, then every 2 days until day 50.
It searches recent fires first. One cycle starts up to two fires and spends at
most 55 seconds on them. Set `FIMRA_FIRE_IMAGERY_CROPS_PER_CYCLE` to change the
number. Places that are listed as steady heat get no pictures.

Every picture of a fire uses the same frame, 640 by 448 pixels and at least 5 km
wide. A fire that needs more than 25 km gets no picture. The frame stays while
the fire and a margin still fit, so older pictures remain comparable. Each scene
gives two pictures with a fixed stretch:

- **Natural colour** uses the red, green and blue bands.
- **Heat and burnt land** uses B12, B8A and B4. Strong heat is bright orange.
  Burnt land and bare soil can both look dark red or brown.

The pictures cannot prove what burned, and the site says so beside them.

[Earth Search Collection 1](https://registry.opendata.aws/sentinel-2-l2a-cogs/)
serves the scenes without an account. The
[Copernicus Sentinel licence](https://ewds.climate.copernicus.eu/licences/ec-sentinel)
permits changes and redistribution with credit for the year of acquisition. The
worker reads only the byte ranges that a frame needs. The evidence JSON records
the scene ID, product baseline, times of acquisition and reading, score, frame
and settings version. File names are SHA-256 checksums.

`FIMRA_FIRE_IMAGERY_CROPS_BUDGET_BYTES` defaults to 2 GiB of unique retained
assets. `FIMRA_FIRE_IMAGERY_CROPS_EVENT_BYTES` defaults to 512 KiB per event.
Most fires use 60 to 210 KiB. The publisher stores each file once and links it
into immutable event releases on the same filesystem. Cleanup removes a file when
its last published link has expired. If a budget is lowered below the retained
usage, new writes pause until space is available. Publisher logs and
`$FIMRA_PUBLISH_DIR/.publisher/imagery-health.json` report usage, limits and the
number of large fires by first-seen year.

### Step times

The publisher logs the time of each step after every cycle, with the slowest
first. `$FIMRA_PUBLISH_DIR/.publisher/step-times.ndjson` keeps one line for each
cycle, and `step-times.old.ndjson` keeps the file before it. Each is about 1 MB,
and the two hold more than a week at the default interval. The web servers never
serve the `.publisher` directory.

```sh
tail -n 288 "$FIMRA_PUBLISH_DIR/.publisher/step-times.ndjson" |
  jq -s 'sort_by(-.total_seconds)[:5][] | {cutoff, total_seconds, steps}'
```

## Fire weather outlook

The public outlook requires both `FIMRA_FIRE_WEATHER_OUTLOOK=1` on the public
data host and a site built with `PUBLIC_FIRE_WEATHER_OUTLOOK=1`. Keep both off
until the public wording review is complete. This slice uses a private Compose
volume and has no database migration.

Use the existing public administrative reference and dedicated publisher role.
Set `FIMRA_ADMIN_SOURCE_VERSION` to the ready version used by the place pages
to generate the regional summaries. With `FIMRA_OUTLOOK_SOURCE=cpc` and `FIMRA_FIRE_WEATHER_OUTLOOK=1` in the host's
private environment file, run from the deployment checkout.

```sh
public_compose() {
  docker compose -p open-fimra-public --env-file .env.public \
    -f deploy/compose/compose.public.yml -f deploy/compose/compose.public-data.yml \
    --profile outlook --profile publishing "$@"
}
public_compose exec -T public-db psql -X -U fimra_public -d fimra_public \
  -v ON_ERROR_STOP=1 < deploy/compose/public/outlook-publisher-grants.sql
public_compose build public-fire-outlook public-publisher
public_compose up -d --no-deps --force-recreate public-fire-outlook public-publisher
```

Check `latest.json` and its `outlook` index on the data host. Verify that the
run, issue time, retrieval time and valid dates are plausible, that the tile
and regional objects load and that the rights register credits CPC’s data.
Then set the repository variable `FIRE_WEATHER_OUTLOOK=1` and run the Public
site workflow on `main`. To disable publication, turn off the host flag,
recreate the publisher, stop the fetch job, and clear the site variable and
rebuild. Previously issued immutable objects follow normal retention and
cache expiry.

The fetcher checks CPC’s catalogue hourly. It retries transport failures with
backoff and leaves the last successful private record in place on failure.
Each new run can use up to 112 MiB of download and scratch space. It reads
only the three shortest leads and the grid window intersecting the country
view. The first three lead days focus the display on short-range conditions
and limit size despite the upstream 16-day horizon. The model usually arrives
roughly a day after its run. Publication stops serving it as current 60 hours
after the model run, allowing for the next daily cycle and a modest delay.
The site removes past valid dates in IST and also checks that deadline when
viewing an older publication.

Cells are selected by centre against the pinned country view mask. Tiles
show whole cells and carry numeric FWI and the [GWIS global classes](
https://gwis.jrc.ec.europa.eu/about-gwis/technical-background/fire-danger-forecast).
State and district summaries use the overlap between each selected model
cell and the masked region in an equal-area projection. The mean and class
shares use covered area with valid FWI as the denominator. Coverage reports
that area as a share of the entire masked region. These are whole-area
statistics. The territorial mask and administrative geometry stay on the
server.

For a later GWIS switch, confirm live-layer caching and republication terms
and obtain a reliable provider model run and issue timestamp from JRC. The
tested numeric TIFF parser is ready for a GWIS `OutlookSource` adapter. Wire
`latest` to the run metadata and fetch `ecmwf.fwi` by valid date using WMS
`GetMap` and `TIME`, with the same window and native resolution across all
three TIFFs. Register the reviewed GWIS source terms, licence link and
modified Copernicus credit for the model run year. Validate the format and
wording in staging before setting `FIMRA_OUTLOOK_SOURCE=gwis` and restarting
the fetcher and publisher together. In the current build, the fetch job rejects
that setting and the publisher reports the outlook as unavailable.

## Official alerts and the weather forecast

`outside_feeds.py watch` checks two public feeds every 15 minutes and keeps
the result in a small cache volume. It needs no database and no key. Set
`FIMRA_OUTSIDE_FEEDS=alerts,forecast`, then start `public-outside` and
recreate `public-publisher`. Leave out a name to turn that feed off.

- `alerts` reads the national SACHET listing and keeps the messages about
  forest fires. `official-alerts.json` quotes the issuing agency's own words
  with its end time and a link to the message. An alert leaves when it ends,
  when the agency replaces or cancels it, or when the feed was unreachable
  for 24 hours. `official-alert-areas.json` holds the exact shapes that the
  agency sent with each alert, as GeoJSON. When a message names no district,
  the publisher lists the districts that its shapes touch. That needs the
  grant in `deploy/compose/public/outlook-publisher-grants.sql`.
- `forecast` reads the midnight and noon GFS runs. `forecast/index.json`
  points to one file for each 4° square, with the daytime maximum
  temperature, lowest humidity, strongest wind and gust, and the day's rain
  on a 0.25° grid for three days. A run older than 36 hours is not published.
  It is a weather forecast. It does not predict where a fire will spread.

## Publish agency ground outcomes

The Fire Map can pull agency-owned static feeds. Set
`FIMRA_GROUND_REPORT_REGISTRY` to a private registry JSON file that only the
publisher can read. Keep it outside the repository and published directory.
With Compose, use a private override to mount its containing directory
read-only in `public-publisher` and set the environment variable to the
container path of the file. The publisher reads it each cycle, so the
operator can replace the file atomically. An unset variable disables
collection and clears report references on the next cycle.

The registry schema is an object with `version: 1` and an `agencies` object.
Each property name is the installation ID agreed with the agency and included
in its signed feeds. This example uses an intentionally invalid key placeholder.

```json
{
  "version": 1,
  "agencies": {
    "example-agency": {
      "display_name": "Example Agency",
      "feed_url": "https://reports.example.invalid/ground-outcomes.json",
      "status": "active",
      "keys": [
        { "public_key": "<Base64 raw Ed25519 public key>", "status": "active" }
      ]
    }
  }
}
```

Verify the agency's public display name and key through a trusted channel.
Feeds require a public HTTPS destination on port 443. The publisher pins
the resolved address for the download, validates the HTTPS certificate, takes
no redirects and allows up to 1 MiB and four seconds per feed. It verifies
the Ed25519 signature, installation ID, timestamp, snapshot sequence and report
schema. During a failed pull it can use the last valid snapshot for up to
48 hours from signing, provided the key is still trusted. Preserve the private
`.publisher/ground-reports/` directory with the publication volume to retain
sequence protection across restarts. If a compromised key advanced the sequence
past the agency database, revoke that key first and clear only that agency's
private cached file before enrolling a fresh key.

Reports attach only to the exact current public dossier ID and respect
`FIMRA_PUBLISH_EVENT_SCOPE`. Signed snapshots remain in the private cache even
when some event IDs have no published page. Merged IDs do not carry their
reports to the survivor. Report objects contain only the operator-approved
agency name and the signed outcome fields. New reports and withdrawals change
the dossier index independently of the event rebuild queue. The publisher
uses its existing public catalogue reads and needs no agency database access.

To stop displaying an agency's reports, set its registry status to `disabled`
or remove its entry. To revoke a key, set its status to `revoked` or remove it.
Rotation can use overlapping active keys. Removal, revocation and retractions
take effect in the next successful catalogue publication. Previously published
immutable files can remain in saved snapshots and CDN or browser caches.

The site also requires `FIRE_GROUND_REPORTS=1` in the Public site workflow, or
`PUBLIC_FIRE_GROUND_REPORTS=1` in a local build, with dossiers enabled. The site
flag controls visibility and fetching from the browser. Registry removal or
withdrawal removes references from the current static data.

## Fire briefs

The briefs and repeated-detection ranking ship off. After wording review, set
`FIMRA_PUBLISH_BRIEFS=1` for the Fire Map publisher. Check the new `briefs`
object in `published/latest.json` against the known archive coverage and
inspect a weekly and seasonal brief before enabling `FIRE_BRIEFS=1` in the
public site workflow. The site build needs access to the publication index to
make the week and slug-plus-LGD place routes. For a self-hosted static site,
rebuild weekly to add the new named week routes. The current week and latest
season pages read their live publication keys.

ISO weeks use Monday through Sunday and the fire season uses November through
June, both in IST. Current periods include available observations on the
in-progress day. Previous-week changes use recorded observations on matched
completed weekdays. Earlier season comparisons use completed days entirely covered by
successful NOAA-20 and NOAA-21 VIIRS archive receipts, with both satellites
required for every day in both periods. The index records the start of the
installed detection archive. The first season has partial archived coverage.
The brief lists which earlier seasons have matched coverage, which can be
zero. Archive receipts describe the available files and leave cloud and
overpass limitations in place.

The briefs use the published event catalogue when `FIMRA_PUBLISH_EVENTS=1`.
On builds with `FIRE_DOSSIER=1`, the event IDs link to their dossiers.

After recurrence is approved for display, enable `FIMRA_PUBLISH_BRIEF_PRIORITY=1`
alongside `FIMRA_PUBLISH_BRIEFS=1`. Verify the seasons used in the
repeated-detection object and keep the site’s `RECURRENCE` flag enabled to show
the ranking and grid metric. The ranking needs at least two complete seasons
with both satellite receipts covering each whole season. Each listed district
and cell had at least one eligible recurrence detection in each of at least
two of those seasons. All VIIRS satellites in the loaded recurrence archive
can contribute detections. Order districts by the number of qualifying
seasons with detections, descending, then by numerical district LGD code.
The tile count is carried in the existing 5 km recurrence grid.

Briefs reuse the incremental area cache, the event dossier catalogue and the
recurrence cache. The first enabled cycle writes older weeks back to the start
of the installed archive. Subsequent cycles reuse completed period objects
unless archive coverage, counts, place codes or published events change.
Each period points to sparse state shards, with district rows keyed by LGD
code. Briefs and the district ranking use names and LGD codes for area
references. The existing publisher and database schema are sufficient. To
remove the feature from delivery,
turn off the corresponding publisher switch and rebuild the site with the
site switch off. Old object URLs follow the existing snapshot retirement rules.
