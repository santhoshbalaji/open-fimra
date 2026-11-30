# Open FIMRA logo

![Bow-tie swath identity sheet with light and dark lockups, standalone marks, favicons and launcher icons](overview.png)

**Bow-tie swath** shows five curved cross-track scans from a polar-orbiting satellite. The bands tilt 18° upward to the right and widen from nadir, directly beneath the satellite, toward both swath edges. This flare recalls the VIIRS bow-tie effect. A copper disc in the middle scan marks one thermal hotspot.

## Files

| File | Use |
|---|---|
| `lockup-light.svg`, `lockup-dark.svg` | Mark and outlined Inter wordmark for light and dark backgrounds |
| `lockup-mono.svg` | One-colour lockup using `currentColor` |
| `mark-light.svg`, `mark-dark.svg`, `mark-mono.svg` | Standalone five-band mark in light, dark and one-colour variants |
| `mark-small.svg`, `mark-small-dark.svg`, `mark-small-mono.svg` | Three-band mark drawn for 24 px |
| `mark-animated-light.svg`, `mark-animated-dark.svg` | Loading or splash mark with a staggered scan animation and a static reduced-motion state |
| `favicon.svg` | Pixel-snapped 16 px tab icon that follows the system colour scheme |
| `favicon-16.png`, `favicon-32.png`, `favicon-48.png` | Transparent tab and shortcut icons for light surfaces |
| `app-icon.svg`, `app-192.png`, `app-512.png` | Launcher artwork on a full-bleed night tile |
| `app-icon-maskable.svg` | Night tile with the mark inside the PWA maskable safe circle. Its paths also fit the central 66 dp safe circle of the Android adaptive icon. |
| `overview.png` | Visual identity sheet |

## Colours and contrast

| Role | Colour | Contrast on the example surface |
|---|---|---|
| Thermal hotspot | Copper `#D46838` | 3.25:1 on paper, 5.09:1 on dark, 4.93:1 on the night tile |
| Scan bands on light | Petrol `#0C2D39` | 13.08:1 on paper |
| Scan bands on dark | Estuary tint `#97B5C1` | 8.46:1 on dark, 8.18:1 on the night tile |
| Wordmark on light | Ink `#14191B` | 16.01:1 on paper |
| Wordmark on dark | Pale ink `#EDF2F4` | 16.24:1 on dark |

The examples use paper `#F7F3EA` and dark `#09161F`. Reserve the night tile `#0A1A23` for app icons and copper for the logo. The circular gap keeps the hotspot distinct from the bands in the one-colour mark.

## Rules

- **Clear space.** Keep at least one hotspot diameter of space between the visible artwork and nearby text, controls or edges.
- **Minimum sizes.** Use the full five-band mark at 32 px and above, the three-band mark from 24 to 31 px, and the pixel-snapped favicon from 16 to 23 px. Use the lockup at 120 px wide and above. Below that, use the standalone mark.
- **One colour.** Use the mono files with a single ink or set `color` for inline SVG. Choose a colour with at least 3:1 contrast against the surface.
- **Placement.** Place the logo directly on a quiet, contrasting surface. The logo never sits inside a box or tile except when used as an app icon or favicon.
- **Artwork.** Keep the original proportions, tilt and spacing. Use the supplied variants and preserve the gap around the hotspot.
