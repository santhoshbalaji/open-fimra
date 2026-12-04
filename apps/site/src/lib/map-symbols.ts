import { markPath, sensorMarks, type MarkShape } from "../../../../packages/map-symbols/geometry";
import tokens from "../../../../docs/design-system/tokens.json";

const { map } = tokens;
export type MapTheme = "light" | "dark";
export type HotspotSource = keyof typeof map.sources | "meteosat";
export type Confidence = keyof typeof map.confidence;
export type RampStep = 0 | 1 | 2 | 3;

export const sourceLabels: Record<HotspotSource, string> = {
  noaa: "NOAA VIIRS direct",
  firms: "NASA FIRMS",
  meteosat: "Meteosat-9 SEVIRI",
  sentinel3: "Copernicus Sentinel-3 SLSTR",
};
export const treeLayerLabel = "Tree cover (ESA WorldCover 2021)";
export const ageSteps = map.age.steps;
export const densitySteps = map.density.steps;
export const densityThresholds = map.density.thresholds;

export type SymbolSpec =
  | { kind: "hotspot"; source: HotspotSource; confidence: Confidence; age: RampStep; selected?: boolean }
  | { kind: "density"; step: RampStep }
  | { kind: "tree" };

const size = 24;
export const symbolSize = size;
const mark = (shape: MarkShape, radius: number) => markPath(shape, size / 2, radius);
const radii = { circle: 6, square: 6, diamond: 8, triangle: 7, cross: 7 };
const insetRadii = { circle: 4.25, square: 4, diamond: 5.5, triangle: 4, cross: 4.25 };
interface Path { d: string; fill?: string; stroke?: string; width?: number; opacity?: number; dash?: number[] }
const mapColor = (css: string, value: string, theme?: MapTheme) => theme ? value : `var(--map-${css})`;
// The compact FIRMS point files identify the feed, which carries both VIIRS and MODIS.
const sourceMarks: Record<HotspotSource, { shape: MarkShape; dash?: number[] }> = {
  noaa: sensorMarks.viirs, firms: { shape: "cross" }, sentinel3: sensorMarks.sentinel3, meteosat: sensorMarks.meteosat,
};

/** The same vector paths can use CSS variables in SVG or resolved colours for MapLibre. */
export function symbolPaths(spec: SymbolSpec, theme?: MapTheme): Path[] {
  const palette = map[theme ?? "light"];
  if (spec.kind === "tree") {
    return [{ d: "M4 4h16v16H4Z", fill: mapColor("forest", palette.forest, theme) }];
  }
  if (spec.kind === "density") {
    return [{
      d: "M7 4h10l5 8-5 8H7l-5-8Z",
      fill: mapColor(`density-${spec.step + 1}`, map.density[theme ?? "light"][spec.step], theme),
      stroke: mapColor("density-outline", palette.densityOutline, theme), width: 1,
      opacity: map.density.opacity,
    }];
  }

  const fill = mapColor(`age-${spec.age + 1}`, map.age[theme ?? "light"][spec.age], theme);
  const outline = mapColor("age-outline", palette.ageOutline, theme);
  const cutout = mapColor("symbol-cutout", palette.symbolCutout, theme);
  const core = map.confidence[spec.confidence];
  const { shape, dash } = sourceMarks[spec.source];
  const paths: Path[] = spec.selected ? [
    { d: mark("circle", 10), stroke: mapColor("selection-halo", palette.selectionHalo, theme), width: 3 },
    { d: mark("circle", 10), stroke: mapColor("selection", palette.selection, theme), width: 1.5 },
  ] : [];
  if (dash) {
    paths.push({ d: mark(shape, radii[shape]), stroke: outline, width: 3, dash });
    paths.push({ d: mark(shape, radii[shape]), stroke: fill, width: 1.5, dash });
    if (core === "solid") paths.push({ d: mark(shape, 2.5), fill });
    if (core === "ringed") paths.push({ d: mark("circle", 2), stroke: fill, width: 1 });
    return paths;
  }
  paths.push({ d: mark(shape, radii[shape]), fill: core === "hollow" ? cutout : fill, stroke: outline, width: 1.5 });
  if (core === "ringed") paths.push({ d: mark("circle", 2.5), stroke: cutout, width: 1.5 });
  if (core === "hollow") paths.push({ d: mark(shape, insetRadii[shape]), stroke: fill, width: 2 });
  return paths;
}

/** Pass the result to MapLibre's addImage with the same pixelRatio. */
export function mapSymbolImage(spec: SymbolSpec, theme: MapTheme, pixelRatio = 2): ImageData {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size * pixelRatio;
  const context = canvas.getContext("2d")!;
  context.scale(pixelRatio, pixelRatio);
  for (const { d, fill, stroke, width, opacity, dash } of symbolPaths(spec, theme)) {
    const path = new Path2D(d);
    context.globalAlpha = opacity ?? 1;
    if (fill) {
      context.fillStyle = fill;
      context.fill(path);
    }
    if (stroke && width) {
      context.strokeStyle = stroke;
      context.lineWidth = width;
      context.setLineDash(dash ?? []);
      context.stroke(path);
    }
  }
  return context.getImageData(0, 0, canvas.width, canvas.height);
}
