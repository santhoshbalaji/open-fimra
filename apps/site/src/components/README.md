# Public site components

- The header, footer, skip link and page head live here. Public routes compose them through `src/layouts/AtlasPage.astro` and use the route labels and paths in `src/lib/pages.ts`.
- `ui/` contains layout, editorial, control and data-display components.
- `map/` contains map chrome. Pass observation data and attribution as props or slots. Use `HotspotSelection` around markers, result rows and detail cards with matching hotspot IDs. Selection changes emit `hotspot-selection-change` from the wrapper. The scrubber emits `map-time-change` for the host to apply the time filter.
- `illustration/` contains themed stills, motion and diagrams. Use `HeroGlobe eager` only in the first view and set `sizes` to match its layout. Mount one `SatellitePass` per page. Pass unique IDs to the satellite and terrain steppers.
- `design/` composes synthetic specimens for `/design`. It has no data dependencies or MapLibre load.

Use the semantic, site and map tokens generated from `docs/design-system/tokens.json` for colours, typography, spacing, motion and surfaces. Keep raw colours and primitive token references out of components. The reference page resolves colour values at build time for its swatches and contrast table.

`src/lib/map-symbols.ts` is the shared glyph source. Astro uses its vector paths for inline SVG. MapLibre can register `mapSymbolImage(spec, theme, pixelRatio)` with `map.addImage(id, image, { pixelRatio })`. Re-register the images with the new theme when the theme changes.
