import tokens from "../../../../docs/design-system/tokens.json";

const { map } = tokens;
export type MapTheme = "light" | "dark";
export type HotspotSource = keyof typeof map.sources;
export type Confidence = keyof typeof map.confidence;
export type RampStep = 0 | 1 | 2 | 3;

export const sourceLabels: Record<HotspotSource, string> = {
  noaa: "NOAA VIIRS direct",
  firms: "NASA FIRMS",
  sentinel3: "Copernicus Sentinel-3 SLSTR",
};
export const treeLayerLabel = "Tree cover (ESA WorldCover 2021)";
export const ageSteps = map.age.steps;
export const densitySteps = map.density.steps;

export type SymbolSpec =
  | { kind: "hotspot"; source: HotspotSource; confidence: Confidence; age: RampStep; selected?: boolean }
  | { kind: "density"; step: RampStep }
  | { kind: "tree" };

const size = 24;
export const symbolSize = size;
const circle = (radius: number) => `M12 ${12 - radius}a${radius} ${radius} 0 1 1 0 ${2 * radius}a${radius} ${radius} 0 1 1 0 ${-2 * radius}Z`;
const shapes = {
  circle: circle(6),
  square: "M6 6h12v12H6Z",
  diamond: "M12 4l8 8-8 8-8-8Z",
};
const insetShapes = {
  circle: circle(4.25),
  square: "M8 8h8v8H8Z",
  diamond: "M12 6.5l5.5 5.5-5.5 5.5-5.5-5.5Z",
};
interface Path { d: string; fill?: string; stroke?: string; width?: number; opacity?: number }
const mapColor = (css: string, value: string, theme?: MapTheme) => theme ? value : `var(--map-${css})`;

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
  const shape = map.sources[spec.source] as keyof typeof shapes;
  const paths: Path[] = spec.selected ? [
    { d: circle(10), stroke: mapColor("selection-halo", palette.selectionHalo, theme), width: 3 },
    { d: circle(10), stroke: mapColor("selection", palette.selection, theme), width: 1.5 },
  ] : [];
  paths.push({ d: shapes[shape], fill: core === "hollow" ? cutout : fill, stroke: outline, width: 1.5 });
  if (core === "ringed") paths.push({ d: circle(2.5), stroke: cutout, width: 1.5 });
  if (core === "hollow") paths.push({ d: insetShapes[shape], stroke: fill, width: 2 });
  return paths;
}

/** Pass the result to MapLibre's addImage with the same pixelRatio. */
export function mapSymbolImage(spec: SymbolSpec, theme: MapTheme, pixelRatio = 2): ImageData {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size * pixelRatio;
  const context = canvas.getContext("2d")!;
  context.scale(pixelRatio, pixelRatio);
  for (const { d, fill, stroke, width, opacity } of symbolPaths(spec, theme)) {
    const path = new Path2D(d);
    context.globalAlpha = opacity ?? 1;
    if (fill) {
      context.fillStyle = fill;
      context.fill(path);
    }
    if (stroke && width) {
      context.strokeStyle = stroke;
      context.lineWidth = width;
      context.stroke(path);
    }
  }
  return context.getImageData(0, 0, canvas.width, canvas.height);
}
