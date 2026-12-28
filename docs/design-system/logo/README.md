# Open FIMRA logo

![Bow-tie swath identity sheet with light and dark lockups, small marks, one ink and launcher icons](overview.png)

The **Bow-tie swath** shows three curved cross-track scans from a polar-orbiting satellite. They tilt 18° upward to the right and widen away from nadir, the point directly beneath the satellite. The break in the centre scan frames a copper hotspot. Every size uses the same drawing.

## Use

- Place the logo directly on the page. Use a tile only for app and browser tab icons. Keep at least one hotspot diameter clear around the artwork.
- Use the horizontal lockup at widths of 120 px and above. Use the standalone mark down to 16 px. The lockup uses the same outlined IBM Plex Sans wordmark in both themes. Its asset dimensions are 249 × 48.
- Use the one-ink assets for single-colour work. Set `color` for inline SVG or use the default black for external images. The gap around the hotspot separates it from the scans in one ink.

| Files | Use |
|---|---|
| `lockup-light.svg`, `lockup-dark.svg`, `lockup-mono.svg` | Three scans and the outlined wordmark |
| `mark-light.svg`, `mark-dark.svg`, `mark-mono.svg` | Standalone mark at all sizes |
| `mark-animated-light.svg`, `mark-animated-dark.svg` | Loading mark with three staggered scans and a static reduced-motion state |
| `favicon.svg`, `favicon-16.png`, `favicon-32.png`, `favicon-48.png` | Browser tab artwork on the night tile |
| `app-icon.svg`, `app-192.png`, `app-512.png` | Square launcher artwork on the night tile |
| `app-icon-maskable.svg`, `app-maskable-512.png` | PWA launcher artwork within the central 40% radius |
| `overview.png` | Identity sheet |

## Colour

| Role | Colour | Contrast on the example surface |
|---|---|---|
| Thermal hotspot | Copper `#D46838` | 3.60:1 on white, 5.20:1 on the site dark canvas, 4.93:1 on the night tile |
| Scans on light | Petrol `#0C2D39` | 14.48:1 on white |
| Scans on dark | Estuary tint `#97B5C1` | 8.63:1 on the site dark canvas, 8.18:1 on the night tile |
| Wordmark on light | Ink `#14191B` | 17.73:1 on white |
| Wordmark on dark | Pale ink `#EDF2F4` | 16.56:1 on the site dark canvas |

The site dark canvas is `#0D1318`. Copper is reserved for the hotspot. The night tile `#0A1A23` maintains contrast even with a browser’s mid-tone tab chrome. Use at least 3:1 contrast for the marks, including single-colour applications.

## Generation

[`source.json`](source.json) holds the scan paths, circle and outlined wordmark. Colours come from [`tokens.json`](../tokens.json). The wordmark uses IBM Plex Sans Medium and Semibold under the [SIL Open Font License](../../../apps/site/public/fonts/ibmplexsans-OFL.txt).

From the repository root, use the locked Playwright install in `apps/site` to render artwork:

```sh
cd apps/site
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium
cd ../..
node scripts/generate-logo.mjs
node scripts/generate-logo.mjs --check
```

The generator writes the reference files, site and Flutter copies, PWA icons, Android adaptive drawables and five legacy launcher densities. The agency web build reads the reference SVGs directly through `apps/web/linked/logo`. The Android adaptive foreground and notification drawable use the same paths with a projection inside the central 66 dp safe circle.

The repository CI job runs `--check` without a browser. It compares SVG and XML bytes, hashes each PNG’s current render inputs and verifies the committed output hash and all copies. This makes the check independent of platform rasterisation differences. When the inputs match, regeneration reuses the recorded PNG bytes.
