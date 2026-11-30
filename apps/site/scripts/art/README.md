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

`prepare.py` downloads the source imagery and the Satpura raster tiles to `.art-cache/`. No credentials are needed. It extracts a roughly 1.4 km terrain window, samples the DEM and WorldCover class 10, and produces display-sized globe textures. It also extracts Natural Earth ocean coastlines. The renderer uses no political boundary data.

`render.mjs` uses the same Three.js scene as the site's satellite pass and uses the generated site tokens for both themes. The terrain is vertically exaggerated so the footprint and tree-cover cells remain legible. The display grid is a simplified sample of the WorldCover classification. PNG renders stay in the ignored cache.

`encode.py` writes the optimized WebP files in `public/media/illustration/`. Concept scenes have 480 px and 960 px versions. The hero also has 720 px and 1440 px versions for larger slots. Only the pass playback fetches the 2K globe textures. Chromium and graphics backends can produce small pixel differences.

The SVG diagrams and charts live in `src/components/illustration/` and are rendered directly from site tokens. See `public/licenses/illustration.txt` for imagery and coastline credits.
