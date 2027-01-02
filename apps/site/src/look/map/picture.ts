import type { IndiaMap } from "../../lib/fire-map/publication";
import { onTheme, rgb } from "./colours";
import { openIndiaMap, placeSize, placeZoom } from "../../../../../packages/india-map/tiles";
import { publicFiles } from "./archives";
import { india as bounds } from "./view";

const world = 512;
const across = (lng: number) => (lng + 180) / 360;
const down = (lat: number) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;

interface Frame { zoom: number; left: number; top: number; width: number; height: number }

/** Draw every tile in the frame at its own size, then scale the whole once, so no joins show. */
async function drawTiles(ctx: CanvasRenderingContext2D, frame: Frame, z: number, pixels: number,
  load: (x: number, y: number) => Promise<CanvasImageSource | null>) {
  const span = world * 2 ** (frame.zoom - z);
  const [x0, y0] = [Math.floor(frame.left / span), Math.floor(frame.top / span)];
  const columns = Math.floor((frame.left + frame.width) / span) - x0 + 1;
  const rows = Math.floor((frame.top + frame.height) / span) - y0 + 1;
  const sheet = new OffscreenCanvas(columns * pixels, rows * pixels).getContext("2d")!;
  await Promise.all(Array.from({ length: columns * rows }, async (_, i) => {
    const column = i % columns, row = Math.floor(i / columns);
    const image = await load(x0 + column, y0 + row);
    if (image) sheet.drawImage(image, column * pixels, row * pixels);
  }));
  const scale = pixels / span;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(sheet.canvas, frame.left * scale - x0 * pixels, frame.top * scale - y0 * pixels, frame.width * scale, frame.height * scale,
    0, 0, frame.width, frame.height);
}

/** Draw the states for the high-months chart without loading the interactive map. */
export function openPicture(host: HTMLElement, files: IndiaMap, states: () => ReadonlySet<number>) {
  const india = openIndiaMap(publicFiles(async () => files), () => {}, 96);
  const surface = document.createElement("canvas");
  let turn = 0;

  async function redraw() {
    const current = ++turn;
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    const [west, south, east, north] = bounds;
    const [x0, x1, y0, y1] = [across(west), across(east), down(north), down(south)];
    const room = width < 500 ? 12 : 20;
    const zoom = Math.log2(Math.min((width - 2 * room) / (x1 - x0), (height - 2 * room) / (y1 - y0)) / world);
    const scale = world * 2 ** zoom;
    const frame = { zoom, width, height, left: (x0 + x1) / 2 * scale - width / 2, top: (y0 + y1) / 2 * scale - height / 2 };
    const ratio = Math.min(devicePixelRatio, 2);
    const target = document.createElement("canvas").getContext("2d")!;
    target.canvas.width = Math.round(width * ratio);
    target.canvas.height = Math.round(height * ratio);
    target.scale(ratio, ratio);
    const chosen = states(), strong = rgb("button"), quiet = rgb("bar"), edge = rgb("map-edge");
    const level = Math.min(placeZoom, Math.max(2, Math.round(zoom + 1 + Math.log2(ratio))));
    await drawTiles(target, frame, level, placeSize, (x, y) =>
      india.drawPlaces(level, x, y, state => chosen.has(state) ? strong : quiet, 255, edge));
    if (current !== turn) return;
    surface.width = target.canvas.width;
    surface.height = target.canvas.height;
    surface.getContext("2d")!.drawImage(target.canvas, 0, 0);
    if (!surface.isConnected) host.prepend(surface);
    host.dataset.drawn = "";
  }

  let settle: ReturnType<typeof setTimeout>;
  let width = host.clientWidth;
  const again = () => {
    clearTimeout(settle);
    settle = setTimeout(() => void redraw().catch(() => { /* The earlier picture stays. */ }), 150);
  };
  onTheme(again);
  new ResizeObserver(() => {
    if (host.clientWidth && host.clientWidth !== width) {
      width = host.clientWidth;
      again();
    }
  }).observe(host);
  return { ready: redraw(), ground: redraw };
}
