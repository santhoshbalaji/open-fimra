import type { Position } from "geojson";
import { patientFetch } from "../../lib/fire-map/patience";
import type { IndiaMap } from "../../lib/fire-map/publication";
import { css, mapColours, nameFont, nameFontReady, onTheme, rgb, writeName } from "./colours";
import { openIndiaMap, placeSize, placeZoom, size as tileSize } from "./tiles";
import { closeZoom, keyItem, outlineFor, shortName, type Bounds, type Labels, type Mark } from "./view";

/** The width of the world at zoom 0, as MapLibre counts it. */
const world = 512;
const kinds = ["day", "days", "week"] as const;
const words = ["Last 24 hours", "1–3 days", "3–7 days"];
const across = (lng: number) => (lng + 180) / 360;
const down = (lat: number) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;
const latitude = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;

export type Outlines = readonly Position[][][];
/** What lies on the ground. */
export interface Drawing {
  marks?: readonly Mark[];
  day?: boolean;
  outline?: Outlines;
  earlier?: Outlines;
  steady?: boolean;
  /** How old the outlines are. Without it they have the colour of the last 24 hours. */
  age?: Mark["age"];
  /** The dots of a past month. */
  paint?: (ctx: CanvasRenderingContext2D, frame: Frame) => void;
  /** Hotspots of other fires. Their shape tells them from this one. */
  others?: { points: readonly Position[]; age: Mark["age"] };
}
export interface Frame { zoom: number; left: number; top: number; width: number; height: number }
export type Ground = (ctx: CanvasRenderingContext2D, frame: Frame) => Promise<void>;

export const viewOf = ({ zoom, left, top, width, height }: Frame) => {
  const scale = world * 2 ** zoom;
  return { west: left / scale * 360 - 180, east: (left + width) / scale * 360 - 180,
    north: latitude(top / scale), south: latitude((top + height) / scale) };
};

/** Draw every tile in the frame at its own size, then scale the whole once, so no joins show. */
export async function drawTiles(ctx: CanvasRenderingContext2D, frame: Frame, z: number, pixels: number,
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

/** A still map without the map library, so a page stays light. */
export function openPicture(host: HTMLElement, options: {
  files: IndiaMap;
  bounds: Bounds;
  /** A place to keep clear while the rest is quieter. */
  focus?: string;
  /** The state whose districts are named, or every district in view. */
  names?: string | "all";
  districts?: boolean;
  maxZoom?: number;
  inside?: (mark: Mark) => boolean;
  /** Show only the states, with these in the strongest colour. */
  states?: () => ReadonlySet<number>;
}) {
  const { files, bounds: [west, south, east, north], focus, names, districts = true, maxZoom = 12.5, inside, states } = options;
  // A picture of the states is drawn again for each choice. Keep every tile, or each choice would download them all.
  const india = openIndiaMap(async () => files, () => { /* The picture is still right without tree cover. */ }, states && 96);
  const labels = names ? patientFetch(files.labels).then(response => response.json() as Promise<Labels>).catch(() => null) : null;
  const surface = document.createElement("canvas");
  const ctx = surface.getContext("2d")!;
  const under = document.createElement("canvas").getContext("2d")!;
  let frame: Frame;
  let drawing: Drawing = {};
  let satellite: Ground | undefined;
  let turn = 0;
  let ready = false;

  function measure() {
    const { clientWidth: width, clientHeight: height } = host;
    const [x0, x1, y0, y1] = [across(west), across(east), down(north), down(south)];
    // Marks and names need a little room at the edges.
    const room = width < 500 ? 12 : 20;
    const zoom = Math.min(maxZoom, Math.log2(Math.min((width - 2 * room) / (x1 - x0), (height - 2 * room) / (y1 - y0)) / world));
    const scale = world * 2 ** zoom;
    frame = { zoom, width, height, left: (x0 + x1) / 2 * scale - width / 2, top: (y0 + y1) / 2 * scale - height / 2 };
  }

  const place = ([lng, lat]: Position) => {
    const scale = world * 2 ** frame.zoom;
    return [across(lng) * scale - frame.left, down(lat) * scale - frame.top] as const;
  };

  async function drawGround(target: CanvasRenderingContext2D, ratio: number) {
    const { zoom } = frame;
    const z = Math.min(12, Math.max(2, Math.round(zoom + Math.log2(ratio / 2))));
    const view = { trees: true, districts, colours: mapColours() };
    if (satellite) {
      await satellite(target, frame);
      return drawTiles(target, frame, z, tileSize, (x, y) => india.drawLines(z, x, y, view));
    }
    if (states) {
      const chosen = states(), strong = rgb("button"), quiet = rgb("bar"), line = rgb("map-edge");
      const wide = Math.min(placeZoom, Math.max(2, Math.round(zoom + 1 + Math.log2(ratio))));
      return drawTiles(target, frame, wide, placeSize, (x, y) => india.drawPlaces(wide, x, y, state => chosen.has(state) ? strong : quiet, 255, line));
    }
    target.fillStyle = css("map-sea");
    target.fillRect(0, 0, frame.width, frame.height);
    await drawTiles(target, frame, z, tileSize, (x, y) => india.drawBase(z, x, y, view, true));
    const strength = Math.min(1, (10.5 - zoom) / 1.5);
    if (!focus || strength <= 0) return;
    target.globalAlpha = strength;
    const wide = Math.min(placeZoom, Math.max(2, Math.round(zoom + 1)));
    await drawTiles(target, frame, wide, placeSize, (x, y) => india.drawFocus(wide, x, y, focus, view.colours.india));
    target.globalAlpha = 1;
  }

  /** Write each name that has room. */
  function drawNames(target: CanvasRenderingContext2D, all: Labels) {
    const taken: number[][] = [];
    const small = frame.width < 500 ? 11 : 12.5;
    target.font = nameFont(small);
    for (const [, name, lng, lat, state] of all.districts) {
      if (names !== "all" && String(state) !== names) continue;
      const text = shortName(name), [x, y] = place([lng, lat]);
      const half = target.measureText(text).width / 2 + 4, tall = small * .8;
      const box = [x - half, y - tall, x + half, y + tall];
      if (box[0] < 0 || box[1] < 0 || box[2] > frame.width || box[3] > frame.height) continue;
      if (taken.some(other => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1])) continue;
      taken.push(box);
      writeName(target, text, x, y, 3);
    }
  }

  function drawOutline(shapes: Outlines, colour: string) {
    ctx.beginPath();
    for (const ring of shapes.flat()) {
      ring.forEach((point, i) => ctx[i ? "lineTo" : "moveTo"](...place(point)));
      ctx.closePath();
    }
    const alpha = ctx.globalAlpha;
    ctx.fillStyle = ctx.strokeStyle = colour;
    ctx.globalAlpha = alpha * .16;
    ctx.fill("evenodd");
    ctx.globalAlpha = alpha;
    ctx.lineJoin = "round";
    for (const [width, line] of [[5, css("map-edge")], [2.2, colour]] as const) {
      ctx.lineWidth = width;
      ctx.strokeStyle = line;
      ctx.stroke();
    }
  }

  /** The names on the ground. */
  let written: Labels | null = null;
  function drawMarks({ marks = [], day = false, outline, earlier, steady: still, age: old = 0, others, paint }: Drawing) {
    if (paint) {
      paint(ctx, frame);
      // The dots of a busy month would hide the names under them.
      if (written) drawNames(ctx, written);
    }
    const colours = [css("fire"), css("fire-days"), css("fire-week"), css("past")];
    const steady = css("steady"), edge = css("map-edge");
    const near = Math.min(1, Math.max(0, (frame.zoom - 5) / 4));
    // The newest lie on top, and a small one is never under a large one.
    for (const mark of [...marks].sort((a, b) => b.age - a.age || b.count - a.count)) {
      const { group, count, age } = mark;
      const colour = group.steady ? steady : colours[age];
      const shape = frame.zoom >= closeZoom && outlineFor(group, day);
      ctx.globalAlpha = inside && !inside(mark) ? .4 : 1;
      if (shape) { drawOutline(shape, colour); continue; }
      const { lon = group.lon, lat = group.lat } = day ? group.day ?? {} : {};
      const root = Math.sqrt(count);
      ctx.beginPath();
      ctx.arc(...place([lon, lat]), Math.min(11 + 5 * near, 3.6 + near + root * (.9 + .5 * near)), 0, 2 * Math.PI);
      ctx.fillStyle = group.steady ? edge : colour;
      ctx.fill();
      ctx.lineWidth = group.steady ? 2.4 : 1.2;
      ctx.strokeStyle = group.steady ? steady : age === 2 ? css("week-edge") : edge;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (earlier?.length) {
      ctx.globalAlpha = .4;
      drawOutline(earlier, still ? steady : colours[old]);
      ctx.globalAlpha = 1;
    }
    if (outline) drawOutline(outline, still ? steady : colours[old]);
    if (!others) return;
    ctx.fillStyle = colours[others.age];
    ctx.strokeStyle = edge;
    ctx.lineWidth = 1.7;
    for (const point of others.points) {
      const [x, y] = place(point);
      ctx.beginPath();
      for (const [dx, dy] of [[0, -5.7], [5.7, 0], [0, 5.7], [-5.7, 0]]) ctx.lineTo(x + dx, y + dy);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }

  function compose() {
    if (!ready) return;
    const { width } = surface;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(under.canvas, 0, 0);
    ctx.setTransform(width / frame.width, 0, 0, width / frame.width, 0, 0);
    drawMarks(drawing);
  }

  /** Prepare the ground out of sight, so the picture never shows half drawn. */
  async function redraw() {
    const current = ++turn;
    if (!host.clientWidth || !host.clientHeight) return;
    measure();
    const ratio = Math.min(devicePixelRatio, 2);
    const next = document.createElement("canvas").getContext("2d")!;
    next.canvas.width = Math.round(frame.width * ratio);
    next.canvas.height = Math.round(frame.height * ratio);
    next.scale(ratio, ratio);
    const [, all] = await Promise.all([drawGround(next, ratio), labels, nameFontReady()]);
    if (current !== turn) return;
    written = satellite ? null : all;
    if (written) drawNames(next, written);
    for (const canvas of [surface, under.canvas]) {
      canvas.width = next.canvas.width;
      canvas.height = next.canvas.height;
    }
    under.drawImage(next.canvas, 0, 0);
    ready = true;
    compose();
    if (!surface.isConnected) host.prepend(surface);
    host.dataset.drawn = "";
  }

  let settle: ReturnType<typeof setTimeout>;
  const again = () => {
    clearTimeout(settle);
    settle = setTimeout(() => void redraw().catch(() => { /* The earlier picture stays. */ }), 150);
  };
  onTheme(again);
  new ResizeObserver(() => { if (host.clientWidth && host.clientWidth !== frame?.width) again(); }).observe(host);

  return {
    ready: redraw(),
    frame: () => frame,
    show(next: Drawing) { drawing = next; compose(); },
    /** Lay another ground under the marks, or go back to the map. */
    async ground(next?: Ground) { satellite = next; await redraw(); },
  };
}

/** Name only what the picture shows now. */
export function pictureKey(marks: readonly Mark[]) {
  return [...kinds.flatMap((kind, age) => marks.some(mark => mark.age === age && !mark.group.steady) ? [keyItem(kind, words[age])] : []),
    ...(marks.some(mark => mark.group.steady) ? [keyItem("steady", "Steady heat")] : [])];
}

/** A round distance and its width on the picture. */
export function scaleBar({ zoom, ...rest }: Frame) {
  const { north, south } = viewOf({ zoom, ...rest });
  const kmPerPixel = 40_075 * Math.cos((north + south) / 2 * Math.PI / 180) / (world * 2 ** zoom);
  const km = [100, 50, 20, 10, 5, 2, 1, .5].find(step => step / kmPerPixel <= 110) ?? .5;
  return { label: km < 1 ? `${km * 1000} m` : `${km} km`, width: km / kmPerPixel };
}
