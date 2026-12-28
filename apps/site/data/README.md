# Sources and methods

The public site presents an archive of satellite observations across India. A
detection represents an active-fire or thermal-anomaly pixel. Repeated detections
can come from one fire. Surface conditions, clouds and the timing of overpasses
affect which fires are detected. The number of detections measures neither the
number of fires nor the area burned.

## Detection series

| View | NASA FIRMS standard-processing product | Time coverage |
| --- | --- | --- |
| Season SVG | `VIIRS_NOAA20_SP` | November 2025–June 2026 |
| Archived five-season summary | `VIIRS_SNPP_SP` | November–June in each season from 2021–22 to 2025–26 |

The source CSVs cover a South Asia bounding box (68°E–98°E, 6°N–38°N).
Within each product the pipeline keeps only `type == 0` (presumed vegetation
fire), restricts dates to each season, and deduplicates on numeric latitude and
longitude, acquisition date and UTC acquisition time. The Natural Earth 1:10m
India point-of-view country geometry is used for the spatial filter. It is never
published or rendered. Physical land and coastline come from Natural Earth.

The forest proxy is ESA WorldCover 2021 v200 class 10 at the detection centre.
The script groups locations by COG and window, reads native 10 m blocks through
HTTP ranges and queries each centre. The check uses tree cover only and can
include plantations and other managed trees. It uses a single 2021 reference
layer for all five seasons. It does not classify legal forest,
and a centre falling outside a tree-cover pixel does not establish that the
whole satellite footprint was outside tree cover. The vegetation denominator is
computed after the product, time, type, duplicate and country filters.
The map groups detections by month and H3 resolution 4 cell. The 2025–26
NOAA-20 series contains 190,010 detections over tree cover out of 583,798
vegetation-fire detections (32.5%).

We acknowledge the use of data and imagery from LANCE FIRMS operated by NASA's
Earth Science Data and Information System (ESDIS).
[NASA FIRMS product and citation information](https://www.earthdata.nasa.gov/data/tools/firms).
The published national percentages are from the Forest Survey of India, India
State of Forest Report 2023, Volume 1, tables 2.3 and 4.14, and use the report's
definitions. [India State of Forest Report 2023](https://fsi.nic.in/uploads/isfr2023/isfr_book_eng-vol-1_2023.pdf).

ESA WorldCover 2021 is produced by the ESA WorldCover consortium and made
available under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
[Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) is public
domain.

## Rebuild the processed assets

Run the following from the repository root with Python available through uv.
The raw data, shapefile and imagery cache can live outside the repository.

```sh
uv run apps/site/scripts/forest.py \
  --noaa20 "$RESEARCH/firms/VIIRS_NOAA20_SP" \
  --snpp "$RESEARCH/firms/VIIRS_SNPP_SP" \
  --india "$RESEARCH/ne/ne_10m_admin_0_countries_ind.shp" \
  --output apps/site/public/data \
  --summary apps/site/data/season.json

```

For the standalone `data/orbit.json` export, the static site build
fetches two-line elements for catalogue number 43013 from
[CelesTrak](https://celestrak.org/), using a committed fallback when unavailable.
Satellite.js propagates the orbit, searches for the first estimated daytime
pass within a nominal half-swath of central India, then samples the track and
its cross-track footprint. If the elements are over seven days from their
epoch, the export describes a historical simulation anchored to that epoch.

`make site-build` installs from the site lockfile and writes static files to
`apps/site/dist`. `make site-dev` starts Astro's local development server.
Both accept the repository's `PNPM` override.

## Live counts, SVG exports and Pages

The public pages read the pinned Fire Map publication in the browser. On
Data, snapshot counts come from the national summary when available. For
earlier snapshots, the 24-hour count comes from the GeoJSON points and the
seven-day count from the FlatGeobuf header using a byte range.

The build still exports `data/season-map.svg` from the archive. It produces
`data/live-map.svg` from the published seven-day points, grouped into H3
resolution 4 cells. The SVG records the map cutoff at build time. A build
without access to the publication produces an SVG labelled unavailable. For a
populated local export, build with `PUBLIC_FIRE_MAP_DATA_URL` set to an
accessible absolute publication URL.

After merging, a maintainer selects **Settings → Pages → Build and deployment →
Source → GitHub Actions**, then runs **Public site** from the Actions tab. The
workflow runs on site changes to main and on manual dispatch. It builds for
https://fimra.cloud with `SITE_BASE=/` and publishes the
static output to the `github-pages` environment. The custom domain is set under
**Settings → Pages → Custom domain**. It uses GitHub's built-in Pages permissions and
requires no API keys or configured secrets.

## Product media and browser checks

The tour captures use the project's seeded demo workspace and synthetic replay.
The phone shows the Flutter browser test build. Each silent
clip records a short sequence of real UI states and plays on request. Original
screenshots and review captures are kept outside the repository. The site ships
compressed WebP stills and WebM clips only.

See the [public site checks](../README.md#checks) for browser commands.
