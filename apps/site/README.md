# Public site

The Fire Map is an Astro page that reads immutable data from the [Fire Map
publisher](../../services/geo-worker/README.md#publishing). The browser uses
GET requests for static files. It needs no API session or third-party
cartography services.

## Configuration

Set `PUBLIC_FIRE_MAP_DATA_URL` when building the site. Use `/published/` on
the Caddy deployment, or an absolute HTTPS directory URL for a separate data
host. A full `latest.json` URL is also accepted. The previous
`PUBLIC_FIMRA_PUBLISH_URL` setting still works. The browser resolves links
within the same publication root and pins all requests to one version until
the page reloads or the user retries. On a separate host, configure CORS for
the site's origin and support GET and byte ranges for FlatGeobuf.

At a site base of `/`, the default is `/published/`. The GitHub Pages
build at `/open-fimra/` has no data URL and displays a Fire Map host notice.
Once a public destination exists, set `PUBLIC_FIRE_MAP_HOST_URL` to its
map page to turn the notice into a link.

## Files and map display

| File | Browser use |
| --- | --- |
| `latest.json` | Revalidated pointer to an immutable version, its original map cutoff and gzip budgets. |
| `freshness.json`, `rights.json` | Per-source status, original observation times, attribution, licences and the independent-monitor notice. |
| `h3-r3.json` through `h3-r6.json` | National overview and progressively finer aggregates. The slider uses the exact published 6 h, 24 h, 72 h and 168 h boundaries. |
| `hotspots-24h.geojson` | Lightweight tree-cover points for the 24 h list and map. |
| `hotspots-7d.fgb` | Spatially indexed tree-cover points. Load on zoom or request, in the visible area, using HTTP ranges. |
| `daily/<UTC day>/points.csv` | On selection, join by `hotspot_id` on the original UTC observation day. Carries FRP, scan and track, satellite and linked source records. |
| `manifest.json` | Direct link on Data. Load when browsing the daily and monthly archive. |

The compact map point formats carry optional `confidence`, `state`,
`state_lgd_code`, `district` and `district_lgd_code` fields. Older files
display unknown confidence. Region counts appear for published tree-cover
points with assigned names. The map draws physical geography only. At close
zoom, density represents observations without a displayed point. Confidence
filters apply to points because the aggregate files have no confidence
dimension. Low and unknown observations share a hollow core.

The cutoff is stale after two hours. A failed poll or six hours since a
poll's last success is reported as delayed. These display thresholds apply
to publication and feed health. The newest observation can be older after a
successful poll. All ages refer to the original published timestamps.

The 650 KB cold-load budget includes scripts, fonts, cartography and required
data. The client reserves up to 110,000 compressed bytes for resolution 3
and 24 h points combined, and checks the publisher's flags as well as the
measured byte sizes. Oversize files wait for explicit loading or zoom.
Caddy compresses the site and JSON/GeoJSON/CSV publication files. FlatGeobuf
is served without compression so byte offsets remain valid.

## Basemap assets

The site build ships a compact derivative of the 0.6 `india-v1` reference
build. Natural Earth 1:10m land, coastlines, rivers and lakes are simplified
and quantized. A reduced Web Mercator ETOPO 2022 hillshade is colourized once
per theme. Physical labels are placed in the site from named landforms and
water bodies. No boundaries or upstream data services are loaded.

To regenerate the national assets, run the following from the repository
root with Shapely 2.1, Pillow and NumPy installed. Move the placement JSON
to `apps/site/src/assets/fire-map/`.

```sh
python apps/site/scripts/compact-basemap.py /path/to/india-v1/public apps/site/public/fire-map
mv apps/site/public/fire-map/etopo-placement.json apps/site/src/assets/fire-map/
```

The three optional close-zoom WorldCover overlays come from the approved
design's light tree-cover rasters. They were resized to 480 px wide or tall
and re-encoded as WebP. The design's Copernicus DEM GLO-30 hillshades add local terrain detail in
the same three landscapes. Both overlays load only when a landscape is in
view at zoom 9 or closer. Credits appear on the map and Data.

## Checks

From `apps/site`, run `pnpm lint`, `pnpm test`, `pnpm check`,
`SITE_BASE=/open-fimra/ pnpm build` and `pnpm test:browser`. The browser
suite builds a second site with the live configuration, creates a synthetic
publication in a temporary directory, and serves it with compression and
HTTP range support. Set `SITE_FIRE_MAP_CAPTURES=/tmp/s14-check` for
national, close-zoom and selected screenshots in both themes.

The indexed weekly test file is synthetic. Regenerate it with GDAL:

```sh
mkdir -p /tmp/fire-map-fixture
FIRE_MAP_FIXTURE_EXPORT=/tmp/fire-map-fixture node --input-type=module -e \
  'import("./scripts/fire-map-fixture.mjs").then(m => m.buildPublication("/tmp/fire-map-fixture"))'
ogr2ogr -overwrite -f FlatGeobuf -oo DATE_AS_STRING=YES scripts/fixtures/hotspots-7d.fgb /tmp/fire-map-fixture/hotspots-7d.geojson
```
