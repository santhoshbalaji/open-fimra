import type { MapColours, Rgb } from "./tiles";

export const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(`--look-${name}`).trim();

export function rgb(name: string): Rgb {
  const ctx = new OffscreenCanvas(1, 1).getContext("2d")!;
  ctx.fillStyle = css(name);
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

export const mapColours = (): MapColours => ({
  sea: rgb("map-sea"), land: rgb("map-land"), india: rgb("map-india"), tree: rgb("map-tree"), line: rgb("map-line"), edge: rgb("map-edge"),
});

export const nameFont = (size: number) => `500 ${size}px "IBM Plex Sans Variable", system-ui, sans-serif`;
export const nameFontReady = () => document.fonts.load(nameFont(26)).catch(() => {});

/** Write a place name with an edge, so it reads on any ground. */
export function writeName(ctx: CanvasRenderingContext2D, name: string, x: number, y: number, edge: number) {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = edge;
  ctx.strokeStyle = css("map-edge");
  ctx.strokeText(name, x, y);
  ctx.fillStyle = css("map-line");
  ctx.fillText(name, x, y);
}

/** Call back when the reader changes between light and dark. */
export function onTheme(change: () => void) {
  new MutationObserver(change).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", change);
}
