# Public site illustration assets

From `apps/site`, install the locked site dependencies and Playwright Chromium. Use Python 3.11–3.13 for the imagery pipeline.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
python3 -m venv .art-cache/venv
.art-cache/venv/bin/pip install -r scripts/art/requirements.txt
.art-cache/venv/bin/python scripts/art/prepare.py
node scripts/art/render.mjs
.art-cache/venv/bin/python scripts/art/encode.py
```

`prepare.py` downloads NASA imagery and the Satpura raster tiles to `.art-cache/`. It makes 2K textures for live playback and caches higher-resolution textures for the hero renders (4096 px day, 3600 px night). It reads native WorldCover class 10 cells and aligns the Copernicus elevation grid to them for directional hillshade. It also writes `src/components/illustration/satpura.json` with the 375 m footprint and its area-weighted tree-cover share.

`render.mjs` uses the live Three.js scene for the globe stills. That scene uses 60-second SGP4 samples from `data/noaa20.tle` starting at 2026-11-27 20:07:20 UTC. The pass, swath width and spacecraft altitude come from the orbital elements and NOAA VIIRS specifications. The spacecraft is enlarged, and the hotspot positions are illustrative. The terrain uses vertical exaggeration of 1.45× and a drape of the native WorldCover cells. PNG renders stay in the ignored cache. Pass `--hero-only` to both `render.mjs` and `encode.py` to update the hero without regenerating the other stills.

`encode.py` makes responsive WebP files in `public/media/illustration/`. The hero has wide desktop and centred compact compositions. Terrain stills reach 1440 px for high-density displays. Live playback loads Three.js and the 2K textures when the reader selects Play. Chromium and graphics backends can produce small pixel differences.

The diagrams and charts live in `src/components/illustration/` and use the site tokens. See `public/licenses/illustration.txt` for credits and licences.
