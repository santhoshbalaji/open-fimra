import { handOver } from "../../../../../packages/india-map/tiles.ts";
import { boxNames, type Dots, type MonthBox, type Months } from "../../lib/fire-map/months.ts";

/** The width of the world at zoom 0, as MapLibre counts it. */
const world = 512;
/** From this zoom on, the map shows each hotspot at its own position. Before it, one dot stands for a place of about 2.4 km. */
export const exactZoom = 7.5;
export interface DotView { zoom: number; left: number; top: number; width: number; height: number }
interface Look { colour: string; edge: string; scale?: number; places?: number }

const across = (lon: number) => (lon + 180) / 360;
const down = (lat: number) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;
const latitude = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;

/** Dots stay small, so close ones can still be told apart. */
const sizes: [zoom: number, radius: number][] = [[3, .35], [4, .5], [5, .7], [6, 1.1], [7, 1.6], [8, 2.3], [10, 3.4], [12, 4.6]];
export function dotSize(zoom: number) {
  const next = sizes.findIndex(([at]) => at >= zoom);
  if (next === 0) return sizes[0][1];
  if (next < 0) return sizes.at(-1)![1];
  const [[z0, r0], [z1, r1]] = [sizes[next - 1], sizes[next]];
  return r0 + (r1 - r0) * (zoom - z0) / (z1 - z0);
}

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
/** Up to this many places all dots can be easy to see. A busy month needs the finest dots. */
const few = 6_000, busy = 20_000;
/** Give fewer places more ink, until the map shows each hotspot at its own position. */
export function dotInk(zoom: number, places: number) {
  const boost = Math.max(0, Math.min(1, Math.log(busy / Math.max(1, places)) / Math.log(busy / few)));
  const grow = 1.1 - .7 * Math.max(0, Math.min(1, (zoom - 6) / (exactZoom - 6)));
  return { radius: dotSize(zoom) + grow * boost, alpha: Math.min(1, (zoom < 4 ? .35 : zoom < 5.5 ? .45 : .8) + .5 * boost) };
}

function firstRow(rows: Uint16Array, minimum: number) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid] < minimum) low = mid + 1;
    else high = mid;
  }
  return low;
}
/** One dot for each place with heat. Many of them in one spot look darker. */
export function drawDots(ctx: Context, { frame, x, y }: Dots, view: DotView, { colour, scale = 1, places = x.length }: Look) {
  const step = 2 ** (view.zoom - frame.zoom), ink = dotInk(view.zoom, places), radius = ink.radius * scale;
  const first = firstRow(y, (view.top - radius) / step - 1);
  const last = firstRow(y, (view.top + view.height + radius) / step + 1);
  ctx.globalAlpha = ink.alpha;
  ctx.fillStyle = colour;
  for (let i = first; i < last; i++) {
    // The place is somewhere in its pixel. Without this the dots would stand in rows.
    const shift = (x[i] * 7919 ^ y[i] * 104729) >>> 0;
    const left = (x[i] + .2 + shift % 61 / 100) * step - view.left, top = (y[i] + .2 + shift % 59 / 97) * step - view.top;
    if (left < -radius || top < -radius || left > view.width + radius || top > view.height + radius) continue;
    if (radius < 1.3) { ctx.fillRect(left - radius, top - radius, 2 * radius, 2 * radius); continue; }
    ctx.beginPath();
    ctx.arc(left, top, radius, 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/** One dot for each hotspot, at its own position. */
export function drawHotspots(ctx: Context, boxes: readonly MonthBox[], view: DotView, { colour, edge, scale = 1 }: Look) {
  const size = world * 2 ** view.zoom, radius = dotSize(view.zoom) * scale;
  ctx.fillStyle = colour;
  ctx.strokeStyle = edge;
  ctx.lineWidth = .8;
  for (const { lon, lat } of boxes) for (let i = 0; i < lon.length; i++) {
    const left = across(lon[i]) * size - view.left, top = down(lat[i]) * size - view.top;
    if (left < -radius || top < -radius || left > view.width + radius || top > view.height + radius) continue;
    ctx.beginPath();
    ctx.arc(left, top, radius, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }
}

/** The bounds of a view with a little room, because a dot reaches over the edge. */
export function boundsOfView({ zoom, left, top, width, height }: DotView) {
  const size = world * 2 ** zoom, room = 6;
  return [(left - room) / size * 360 - 180, latitude((top + height + room) / size), (left + width + room) / size * 360 - 180, latitude((top - room) / size)];
}

/** Read what a view needs, and give back how to draw it. */
export async function readMonth(months: Months, key: string, view: DotView) {
  if (view.zoom < exactZoom) {
    const dots = await months.dots(key);
    return (ctx: Context, now: DotView, look: Look) => drawDots(ctx, dots, now, look);
  }
  const boxes = await readBoxes(months, key, boxNames(boundsOfView(view)));
  return (ctx: Context, now: DotView, look: Look) => drawHotspots(ctx, boxes, now, look);
}

const density = new WeakMap<Months, Map<string, number>>();
function placesIn(months: Months, keys: readonly string[], pictures: readonly Dots[]) {
  if (pictures.length === 1) return pictures[0].x.length;
  let counts = density.get(months);
  if (!counts) density.set(months, counts = new Map());
  const key = keys.join(), known = counts.get(key);
  if (known !== undefined) return known;
  const cells = new Set<number>();
  for (const { x, y, frame } of pictures) {
    const step = 2 ** (5 - frame.zoom);
    for (let i = 0; i < x.length && cells.size < busy; i++) {
      cells.add(Math.floor(x[i] * step) * 65_536 + Math.floor(y[i] * step));
    }
    if (cells.size >= busy) break;
  }
  counts.set(key, cells.size);
  return cells.size;
}

/** Draw a tile of the selected month or season. */
export async function monthTile(months: Months, keys: readonly string[], zoom: number, x: number, y: number, look: Look) {
  const view = { zoom, left: x * world, top: y * world, width: world, height: world };
  const ctx = new OffscreenCanvas(2 * world, 2 * world).getContext("2d")!;
  ctx.scale(2, 2);
  if (zoom < exactZoom) {
    const pictures = await Promise.all(keys.map(key => months.dots(key)));
    const places = placesIn(months, keys, pictures);
    for (const dots of pictures) drawDots(ctx, dots, view, { ...look, places });
  } else {
    const names = boxNames(boundsOfView(view));
    for (const boxes of await Promise.all(keys.map(key => readBoxes(months, key, names)))) drawHotspots(ctx, boxes, view, look);
  }
  return handOver(ctx.canvas);
}

export const kmBetween = ([lon, lat]: readonly [number, number], [x, y]: readonly [number, number]) =>
  Math.hypot((x - lon) * Math.cos((lat + y) / 2 * Math.PI / 180), y - lat) * 111.2;

export interface Seen { time: number; satellite: string; at: [lon: number, lat: number] }
/** The hotspots around a point, with the newest first. */
export function hotspotsNear(boxes: readonly MonthBox[], at: readonly [number, number], km: number): Seen[] {
  return boxes.flatMap(({ lon, lat, time, satellite }) => Array.from(lon, (x, i): Seen => ({ time: time[i], satellite: satellite[i], at: [x, lat[i]] })))
    .filter(seen => kmBetween(at, seen.at) <= km).sort((a, b) => b.time - a.time || a.satellite.localeCompare(b.satellite));
}
async function readBoxes(months: Months, key: string, names: readonly string[]) {
  return (await Promise.all(names.map(name => months.box(key, name)))).filter(box => box !== null);
}
export async function readNear(months: Months, key: string | readonly string[], at: readonly [number, number], km: number) {
  const room = km / 90;
  const names = boxNames([at[0] - room, at[1] - room, at[0] + room, at[1] + room]);
  const keys = typeof key === "string" ? [key] : key;
  return hotspotsNear((await Promise.all(keys.map(month => readBoxes(months, month, names)))).flat(), at, km);
}
