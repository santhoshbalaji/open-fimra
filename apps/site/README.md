# Public site

The public site is built with Astro. The Fire Map is its home page. Fires,
States and Season give the numbers, with links back to the map. The browser
reads static files from the [Fire Map publisher](../../services/geo-worker/README.md#publishing)
without an API session.

Open FIMRA is an independent open-source project. It is not an official
system of the Government of India or of any state government.

## Configuration

Set `PUBLIC_FIRE_MAP_DATA_URL` when building the site. Use `/published/` on
the Caddy deployment, or an absolute HTTPS directory URL for a separate data
host. A full `latest.json` URL is also accepted. The previous
`PUBLIC_FIMRA_PUBLISH_URL` setting still works. The browser resolves links
within the same publication root and pins all requests to one version until
the page reloads or the user retries. On a separate host, configure CORS for
the site's origin and support GET, HEAD and single byte ranges for FlatGeobuf.

At a site base of `/`, the default when the setting is absent is `/published/`.
The GitHub Pages build for `https://fimra.cloud` passes the repository Actions
variable `FIRE_MAP_DATA_URL` as `PUBLIC_FIRE_MAP_DATA_URL`. When the variable
is unset or empty, the map says that the site has no published hotspots.
`PUBLIC_FIRE_MAP_HOST_URL` can still set the destination of a fire record's
map link when there is no configured publication. Follow the
[public launch runbook](../../deploy/README.md#public-launch) to enable live data.

The event dossier route is omitted from the build by default. After D5 wording
approval, set the GitHub repository variable `FIRE_DOSSIER=1` and run the Public
site workflow on `main`. For a local build use `PUBLIC_FIRE_DOSSIER=1`.
This adds the Fires list and the fire panel on the home page.
`/fires/?id=<event ID>` opens that panel. The static host's `404.html` also
forwards `/fires/<event ID>` to the same lookup. The fire lookup uses the
configured publication root or `https://data.fimra.cloud/published/`.

The page of one fire starts with the newest passes in its `summary.json`. It
says “last N passes” only when the file lists every later pass and none is
missing. Otherwise it gives a total with its dates. The list of nearby fires
comes from `fire-groups.json`, `hotspot-events.json` and the seven-day points,
which the page asks for after the fire itself has loaded.

Agency ground reports are hidden by default. After wording approval, set
`FIRE_GROUND_REPORTS=1` alongside `FIRE_DOSSIER=1` in the Public site workflow.
For a local build use `PUBLIC_FIRE_GROUND_REPORTS=1`. The static dossier reads
reports only for the resolved event. See the
[publisher registration guide](../../services/geo-worker/README.md#publish-agency-ground-outcomes).

Detection recurrence is off by default. To enable it after reviewing the
published files, set the GitHub repository variable `RECURRENCE=1` and run the
Public site workflow on `main`. For a local build use `PUBLIC_RECURRENCE=1`.
About the data shows the archive coverage, and Briefs can show repeated detections.

The words about heat mostly on mapped cropland are off by default. When the
publisher runs with `FIMRA_PUBLISH_FARMLAND_RULE=1`, set the repository variable
`FARMLAND_RULE=1` and run the Public site workflow on `main`. For a local build use
`PUBLIC_FARMLAND_RULE=1`.

Visits are not counted by default. To count them in your own
[Umami](https://umami.is), set the repository variables `VISIT_COUNTER_URL` (its
`/api/send` address) and `VISIT_COUNTER_WEBSITE` (the website ID). The privacy
notice then explains the count. It describes a server that changes the visitor
code every day, does not store the city and deletes records after 18 months, so
set yours up the same way or change the text. For a local build, set both
`PUBLIC_VISIT_COUNTER_URL` and `PUBLIC_VISIT_COUNTER_WEBSITE` and set `SITE_URL`
to the site's address. The page sends its own small requests for page views,
selected actions and page speed. It keeps a daily new-or-returning note locally
and loads no script from the counter.

Fire briefs are omitted by default. After wording review, verify the publisher
has a `briefs` pointer, set the repository variable `FIRE_BRIEFS=1` and run the
Public site workflow. The daily site build refreshes named week routes when Briefs is enabled.
With a local build, set `PUBLIC_FIRE_BRIEFS=1` and use a build-reachable
`PUBLIC_FIRE_MAP_DATA_URL` so Astro can enumerate the weekly and place routes.

### When the data host is slow

Pages read published files through `src/lib/fire-map/patience.ts`. One try may
take 25 seconds and all tries for one file 45. After an error the page asks
again in 1, 2 and 4 seconds, and after a `429` in 11. A second reader of a file
gets the answer to the request that is already on its way. A `404` is final.

The map draws its background and borders without the publication. After four
seconds without data, the words for loading say that it is slow. When the tries
run out, the page offers a button.

After a page has loaded its first files, the browser keeps the pointer of that
publication in local storage, under `fimra-last-<page>`. On the next visit, if
the newest publication does not load in three seconds, the page opens the kept
one. It shows the time of that data, says that it still looks for newer data,
and goes on trying once a minute. The map then takes the newer data by itself,
and the other pages offer a button. A pointer is used for three hours. The
publisher keeps 12 versions by default, which is three hours at one version
every 15 minutes, so files of an older one can be gone.
`fimra-india-map` holds the names of the map picture files for seven days. The
site build puts the same list in the pages with a map, so a first visit also has
borders at once.

The GitHub Pages build is scheduled daily at 05:41, 11:41, 17:41 and 23:41 UTC. It pins one publication for
the state and district pages, the States table and Season. Those pages include
the data time and their main counts in the HTML. The browser updates the same
figures from a single publication. If a required file still fails after retries,
the build fails so GitHub Pages keeps serving the previous site.

Districts with fewer than 50 hotspots in forest or tree cover in the latest
complete published season stay linked from their state and carry `noindex`.
The sitemap lists the other districts, all states and the main public pages.
It uses the data time for pages that embed publication counts.

For an offline build with no data, omit the publisher URL and `SITE_URL`.
The browser checks use a local synthetic publication. `SITE_BUILD_DATA_URL`
can point the build at a reachable copy when the browser uses a relative URL.

`/briefs/current/` and `/briefs/season/` read the latest published periods.
Each place has one static route with a period selector and a
`?period=<key>` link. Briefs load the pinned JSON in the browser and the print
stylesheet keeps the report, its coverage and comparisons.

The repeated-detection page also requires
`PUBLIC_RECURRENCE=1` and the publisher’s repeated-detection objects. Event
dossier links require `PUBLIC_FIRE_DOSSIER=1`.

## Files and map display

| File | Browser use |
| --- | --- |
| `latest.json` | Short-lived pointer to an immutable version, its original map cutoff and gzip budgets. Retry explicitly revalidates it. |
| `freshness.json`, `rights.json` | Per-source status, original observation times, attribution, licences and the independent-monitor notice. |
| `fire-groups.json` | Map marks, pixel outlines, pass counts and links to tracked fires. |
| `hotspots-24h.geojson` | Tree-cover points and observation times for the last 24 hours. |
| `hotspots-7d.fgb` | Spatially indexed tree-cover points. The map loads a subset by area using HTTP ranges. |
| `daily/<UTC day>/points.csv` | Download on Data. Includes source and observation details. |
| `manifest.json` | Direct link on Data. Maps logical file names to their published paths, lengths and checksums. |
| `areas/recurrence/index.json` | National detection recurrence counts and loaded VIIRS satellites by UTC calendar year. |
| `areas/recurrence/grid.pmtiles`, `areas/recurrence/district/<LGD>.json` | Counts of distinct seasons and years per 5 km EPSG:6933 cell or district. District files carry names and LGD codes. |

The site reads content-addressed objects through the snapshot pointer and
its area and download indexes. It also reads legacy version-local files while
those snapshots remain available. The archive picker fetches the download
inventory when opened.

The map groups nearby hotspots and draws the satellite pixel outlines at
close zoom. The publication assigns states and districts to observations.
The map uses the same place codes in its links and saved places.

The cutoff is stale after two hours. A failed poll or six hours since a
poll's last success is reported as delayed. A source marked `false` in
`freshness.json`'s `enabled_sources` is shown as “Not enabled”. An enabled
source without a poll report is shown as “No report”. Older publications
without the field continue to show the status based on their feed records.
These display thresholds apply
to publication and feed health. The newest observation can be older after a
successful poll. All ages refer to the original published timestamps.

The 650 KB cold-load budget includes scripts, fonts, cartography and required
data. The Data page checks the publisher's gzip size before loading a large
24-hour points file to count it. Caddy compresses the site and JSON,
GeoJSON and CSV publication files. FlatGeobuf is served without compression
so byte offsets remain valid.

## Shareable map URLs

The Fire Map is at `/`. `/map/` forwards its query and fragment. Old
`/large-fires/` links open Large fires in the map with their time and place.
`window` accepts `24h`, `7d`, `season` or an archived month as `YYYY-MM`.
Older links with `window=168` still open the seven-day view. `view` gives
longitude, latitude and zoom. `#place=<state>-<district>` gives the two LGD
codes. A single state or district code also works.

## Basemap assets

The site uses [boundary and tree-cover pictures](../../tools/reference-data/README.md#boundary-pictures-for-the-fire-map)
from `basemap/india/latest.json`. It also ships simplified Natural Earth land,
coast, rivers and lakes for the area around India. To rebuild the local file,
get the 1:10m land, river centreline and lake GeoJSON files and run this from
the repository root with Shapely 2.1.

```sh
python apps/site/scripts/compact-basemap.py /path/to/natural-earth apps/site/public/fire-map
```

## Fonts

Run `node scripts/share-picture.mjs` from `apps/site` after updating the logo,
type or colours used in the social card. The script uses the installed
Playwright Chromium to render `public/media/share.png` and copies the 192 px
repository logo for the Organization metadata. To render a full-size and
300 px preview without changing the site assets, give the script a review
folder and, optionally, a folder containing the proposed logo files.

The site serves FIMRA Mono, a renamed copy of the Latin IBM Plex Mono subset
originally checked in with the site. FontTools changed the family, full,
PostScript and unique names. The glyphs and metrics are identical. See the
[IBM copyright and SIL Open Font License](public/fonts/ibmplexmono-OFL.txt).

## Software licences

Astro writes `licenses/third-party.txt` from the installed licences of the
browser bundle, MapLibre's prebundled dependencies and satellite.js, which
generates the orbital data. The build also includes
release notices for [PMTiles 4.5.0](https://github.com/protomaps/PMTiles/blob/3b10e67edb65c6b04549f74c0279cef8328d859c/LICENSE)
and [zstd-wasm 0.0.27](https://github.com/bokuweb/zstd-wasm/blob/87277ab93c2861d6c265a2ff43c7e7fb14d9a8c5/README.md#license),
whose npm tarballs omit licence files.

## Checks

From `apps/site`, run `pnpm lint`, `pnpm test`, `pnpm check`,
`SITE_BASE=/open-fimra/ pnpm build` and `pnpm test:browser`. Install
Playwright Chromium and WebKit first. Set `SITE_PART` to `pages`, `map`,
`numbers`, `fires` or `slow` to run one group. The browser checks use
synthetic publications with HTTP range support, check axe, keyboard access,
narrow screens and old addresses, and exercise the map in WebKit.
`pnpm test:briefs` checks the optional Briefs pages. Set `SITE_LOOK_CAPTURES`
to a directory outside the repository to save review pictures.

The indexed weekly test file is synthetic. Regenerate it with GDAL:

```sh
mkdir -p /tmp/fire-map-fixture
FIRE_MAP_FIXTURE_EXPORT=/tmp/fire-map-fixture node --input-type=module -e \
  'import("./scripts/fire-map-fixture.mjs").then(m => m.buildPublication("/tmp/fire-map-fixture"))'
ogr2ogr -overwrite -f FlatGeobuf -oo DATE_AS_STRING=YES scripts/fixtures/hotspots-7d.fgb /tmp/fire-map-fixture/hotspots-7d.geojson
```

## Public pages

Pages in `src/pages` import their implementation directly. The public
layout and the map and numbers pages live in `src/look`. The pages use the
variable Latin subset of IBM Plex Sans. See the
[IBM copyright and SIL Open Font License](public/fonts/ibmplexsans-OFL.txt).

### Places on the Fire Map

The India panel starts on **Top districts** even when this browser has saved
places. States and My places share the same space. Select a row to open a
place on the map, or use Search. Save place keeps only place codes in this
browser. The map still opens shared links and remembers the last map settings.

A state is `#place=<state>` in the address and a district is
`#place=<state>-<district>`, both with LGD codes. 36 districts have the same
code as a state, so a district always goes with its state in links, saved
places and the TV view. Older links and saves with one code still work. A code
that both a state and a district have opens the state.

Search also finds districts by common and former names, from
`src/lib/portal/district-names.ts`. Every page keeps the official name.

The headline counts hotspots in forest or tree cover. The other-land total
uses the difference between the two published counts. India's first rows
come from `top_districts`. State rows use the period column in the state
directory. Each state joins `top_areas` to its district registry. Fire filters
change the unit to matching possible fires and rebuild the rankings, including
saved places. Heat, satellite and "seen more than once" follow the chosen
time. The groups hold these facts for the week only, so for 24 hours the map
works them out from the 24-hour points, with the publisher's rules. If those
points do not load, the map says so and shows everything. The line beside Done
names both units, marks and possible fires. They differ when marks share one
large fire or are steady heat, and the line says so. Heat and satellite sit
behind More, which opens by itself while one of them is in use. Official pre-fire alerts via NDMA and the forecast have their
own scope. The app keeps official messages separate and honours district
limits and expiry.

A map group can cross district lines. Its latest point supplies both its place
and its time. The large-fire list uses the latest matching group for each
linked record and excludes steady heat. The full record has its own history.
Local observation times use point codes. District rows group observations by
IST date, minute and satellite. The short NOAA GFS forecast uses the same map
label position as the district page and expires with the publisher's 36-hour
limit.

One mark can hold several fires. When a reader chooses it, the map looks up the
record of each of its hotspots in `hotspot_events` and lists the fires with
their place, last sighting and hotspots. The line below adds the numbers up and
names the hotspots without a record. A mark with one fire has no list. The row
with the position can copy it, share it or open a maps app. Nothing leaves the
page before the reader chooses one of these.

On a phone, Filters and Layers are sheets that hold the keyboard until they
close. Layers chooses only what the map draws. The kind of land is chosen beside
the count. The map is high enough there for all of India at zoom 2.5, where tree
cover and the names of the states start. The key names tree cover only from that
zoom on.

The TV view keeps the place, the count, six rows, the time of the data, any
delay, 112 and the key in view. The daily bars, the comparison, the forecast and the
observation times show only on a screen with room for all of them.

The week player covers the same 168 hours as the 7-day count, so it has eight
dates in India. The first starts at the hour of the cutoff and is marked as a
part of a day.

Daily bars always come with the same numbers as a table. The pale marks for 3 to
7 days have a dark rim (`--look-week-edge`) on a light map.

State and My places pages list fires seen more than once from the same marks,
for 24 hours or 7 days. They add the tracked fires of the short event listing,
which stops at 24 KB. The Fires page counts fire records, and one mark can hold
more than one, so the two numbers can differ. The page says so. A district page
lists every possible fire of the week, with its last sighting, its approximate
position and the hotspots of the whole fire. The tables count a large fire once,
in the place where it was last seen. The marks do not reach back to November, so
Season has no such count and links to the Large fires page. On a phone these
pages have a button to the map and load no picture of it. An official alert
shows its agency and end, and opens to show its text.

The panel reuses the current publication. Choosing a place loads points for
local times when needed. If the host sends the whole weekly file in response
to a range request, the map reuses its index for subsequent views. District
selection also loads the forecast index and tile. Open the map time to see
feed checks and the steady heat explanation.
Delay warnings stay in the panel. Only Season requests the comparison and
shows daily bars. The headline covers all satellites, while the comparison
uses both published counts for complete matching days on NOAA-20 and NOAA-21.
Missing data and a reported zero have different messages. A file that does not
load has a message with a button to ask for it again. `src/look/again.ts` does
this for the parts of a page, such as the forecast, hospitals and official
alerts. To hide the hospitals, publish an index without states: the data host
sends no CORS header with a missing file, so the browser cannot tell it from a
failure.

A page keeps the room of a part that is on its way, so nothing in view moves
while it loads. `scripts/check-layout.mjs` measures this on a slow line.

### Past months

When the publication has `months`, a list of months stands beside 24 hours, 7
days and Season on the map, the TV view, States, the pages of the places, Fires,
Large fires and Season. The Data page shows the count of the chosen month in
Indian time beside the files in UTC. Without `months` the list stays hidden, and
a link to a month opens the page of today with a line that says so.

| Page | Address of a month |
| --- | --- |
| Map, TV view, Large fires | `?window=2025-03` |
| States, state, district, Fires, Season | `#2025-03` |
| Data | `?month=2025-03` |

`src/lib/fire-map/months.ts` reads the files. India needs `month.json` and one
picture of dots, together about 33 KB for March 2025. A state adds one file with
its days, districts and large fires. Close in, the map reads the square degrees
in view. No page reads a whole month of points.

A page in a past month shows an Archive line with a way back, and nothing that
is about now: no forecast, no official alert, no "hours ago" and no feed check.
Dots are brown, because red is for heat that is seen now. Dots and marks can lie
on top of each other, so one press lists everything behind it.

Fires and Large fires share `src/look/browse.ts`: filters by state, district and
fire ID (`state`, `district` and `find` in the address), totals for each place
and day, and then six fires at a time. A past month holds large fires only, and
the page says so. The 24 hours, the 7 days and a month go by the last sighting.
A season goes by the first one. A past month does not load the list of every
fire.

The publication says which rule makes a fire large. With `large_rule` in
`latest.json` the pages give the rule of the Forest Survey of India, the season
picker of Large fires stays hidden, and a month for all of India lists its 1,000
biggest fires. A state lists every one. A large fire without a page opens the
same address with its month and state, and shows the facts of that month.
`src/look/LargeRule.astro` holds the words of both rules.

`SITE_PART=numbers pnpm test:browser` runs `scripts/check-months.mjs` on made-up months
from `scripts/month-fixture.mjs`.

## Satellite pictures

Satellite pictures on the Fire Map are off by default. After wording review, set
the GitHub repository variable `SATELLITE_PICTURES=1` and run the Public site
workflow on `main`. For a local build use `PUBLIC_SATELLITE_PICTURES=1`. The
control appears from zoom 9. When a visitor selects Satellite, the browser asks
NASA CMR for recent dates, checks one coarse tile per date for cloud and gaps,
and loads 30 m Harmonized Landsat and Sentinel-2 tiles from NASA GIBS. No picture
is stored or served by the publisher.

With the repository variable `SHARP_SATELLITE=1` as well (`PUBLIC_SHARP_SATELLITE=1`
for a local build), the browser also asks the Microsoft Planetary Computer for the
newest clear Sentinel-2 day from zoom 11 and lays its 10 m tiles over the picture
from NASA. The service is free, needs no key and gives no uptime promise. It
refuses requests when it is busy, so the site asks for six tiles at a time, tries
again and keeps the picture from NASA below. Clear the variable and run the Public
site workflow to go back to NASA alone.

With the repository secret `DETAILED_SATELLITE_KEY` as well
(`PUBLIC_DETAILED_SATELLITE_KEY` for a local build), the reader can also choose
Esri World Imagery, an older picture with far more detail, and zoom in further.
The key belongs to a free ArcGIS Location Platform account. Give it the basemap
styles privilege only and lock it to the address of the site, because every reader
can see it. Keep pay-as-you-go off, so that access stops at the free monthly limit
and costs nothing. A key lasts one year at most. The site asks Esri once per visit
whether the key still works. If it does not, the newest picture shows instead.
Esri's credit must stay on the map. Delete the secret and run the Public site
workflow to remove the choice.

The fire weather outlook is off by default. After wording review and validation
of the publisher output, set the GitHub repository variable
`FIRE_WEATHER_OUTLOOK=1` and run the Public site workflow on `main`. For a local
build use `PUBLIC_FIRE_WEATHER_OUTLOOK=1`. About the data and Data explain
the index and regional summaries for readers using the published files.
