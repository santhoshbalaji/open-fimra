# Map ramp checks

The token checks composite density at its resting 86% opacity and tree cover at 20% over land. The four surfaces are the ocean canvas, inland water, land and land with tree cover. Contrast is the minimum WCAG relative-luminance ratio over those surfaces.

| Graphic | Light | Dark |
| --- | ---: | ---: |
| Age fills, newest to oldest | 4.76, 3.57, 2.35, 3.37 | 4.19, 5.34, 6.72, 3.91 |
| Age outline | 10.80 | 9.65 |
| Density fills, lowest to highest | 1.06, 1.22, 2.14, 4.33 | 1.13, 1.55, 3.13, 6.03 |
| Density outline | 6.97 | 5.04 |
| Selected ring | 4.84 | 5.58 |
| Hover outline | 6.31 | 6.62 |
| Physical label | 4.57 | 4.79 |

Use continuous outlines for the age and density marks. The palest density fills and two light age fills rely on the outline for 3:1 contrast against the map. The tree fill is a contextual overlay and the agency map also draws its boundary. Source uses shape, confidence uses the core, and age and count are available as text when inspecting a mark. The ring and halo have 7.62:1 light and 9.59:1 dark contrast against each other.

The table shows the closest pair of swatches in each ramp after composition on each surface, as CIELAB ΔE76. The simulations use the 100% severity matrices on linear sRGB. The automated floor of ΔE76 9 is a project check for this palette. It is separate from WCAG contrast. [Machado, Oliveira and Fernandes](https://www.inf.ufrgs.br/~oliveira/pubs_files/CVD_Simulation/CVD_Simulation.html).

| Ramp | Standard | Protanopia | Deuteranopia | Tritanopia |
| --- | ---: | ---: | ---: | ---: |
| Light age | 12.4 | 14.2 | 9.8 | 9.8 |
| Dark age | 26.7 | 10.4 | 9.4 | 21.0 |
| Light density | 28.3 | 21.7 | 16.0 | 19.5 |
| Dark density | 28.2 | 24.0 | 19.2 | 20.9 |

Density stays sequential under all three simulations. Adjacent stops differ by at least 10 L* units, descending on light land and ascending on dark land. The 6–24 h light age stop uses a deeper vermilion than the design mock so it remains distinct from 1–3 d under deuteranopia. Age is categorical. The sensor shape and confidence core remain consistent across the age ramp.
