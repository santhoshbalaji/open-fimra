import { handOver } from "./hand-over.ts";
import type { PMTiles } from "pmtiles";
import type { IndiaMap } from "../../lib/fire-map/publication";

export type Rgb = readonly [number, number, number];
export interface MapColours { sea: Rgb; land: Rgb; india: Rgb; tree: Rgb; line: Rgb; edge: Rgb }
export interface TileView { trees: boolean; districts: boolean; colours: MapColours }

export const size = 1024;
const canopyZoom = 10;
/** Tiles closer than this hold India and its edges only. */
const worldZoom = 6;
export const placeZoom = 7;
export const placeSize = 256;
const worldSize = (zoom: number) => 2 ** zoom * placeSize;

type Kept<T> = Map<string, Promise<T>>;
type Source = { open: () => Promise<PMTiles>; packed: Kept<ArrayBuffer | undefined>; recent: Kept<ImageBitmap | null>; keep: number };
const plain: ImageBitmapOptions = { colorSpaceConversion: "none", premultiplyAlpha: "none" };

/** The data host refuses an address that asks too often, for about ten seconds. Many people can share one address. */
const waits = [1_500, 11_000];
const packedTiles = 250;
/** A part that hangs is asked for again, like one that is refused. */
const partLimit = 25_000;

function source(address: () => Promise<string>, keep: number): Source {
  let archive: Promise<PMTiles> | undefined;
  const open = () => archive ??= Promise.all([address(), import("pmtiles")]).then(([url, { FetchSource, PMTiles }]) => {
    const file = new FetchSource(url);
    const read = (offset: number, length: number, signal?: AbortSignal, etag?: string) =>
      file.getBytes(offset, length, signal ?? AbortSignal.timeout(partLimit), etag);
    return new PMTiles({
      getKey: () => url,
      async getBytes(...range) {
        for (const wait of waits) {
          try { return await read(...range); } catch { await new Promise(resolve => setTimeout(resolve, wait)); }
        }
        return read(...range);
      },
    });
  }).catch(error => {
    archive = undefined;
    throw error;
  });
  return { open, packed: new Map(), recent: new Map(), keep };
}

/** Load something once and keep the newest few. */
function once<T>(kept: Kept<T>, key: string, keep: number, load: () => Promise<T>) {
  const known = kept.get(key);
  if (known) return known;
  const task = load();
  kept.set(key, task);
  task.catch(() => kept.delete(key));
  if (kept.size > keep) kept.delete(kept.keys().next().value!);
  return task;
}

/** Keep only a few decoded tiles, because each large one takes 4 MB. The files they come from are small, so keep more of those. */
function tile({ open, packed, recent, keep }: Source, z: number, x: number, y: number) {
  const key = [z, x, y].join("/");
  return once(recent, key, keep, async () => {
    const data = await once(packed, key, packedTiles, async () => (await (await open()).getZxy(z, x, y))?.data);
    return data ? createImageBitmap(new Blob([data], { type: "image/webp" }), plain) : null;
  });
}

function canvas(width: number, height = width) {
  return new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
}

/** Draw a tile, or this part of a wider one. The whole is drawn, so no join shows where its parts meet. */
function drawWithin(ctx: OffscreenCanvasRenderingContext2D, image: ImageBitmap, x: number, y: number, steps: number) {
  const corner = 2 ** steps - 1;
  ctx.drawImage(image, -(x & corner) * size, -(y & corner) * size, size * 2 ** steps, size * 2 ** steps);
}

const mix = (from: number, to: number, share: number) => from + (to - from) * share;

/** Draw the base map from two kinds of tile: land with its lines, and tree cover. */
export function openIndiaMap(files: () => Promise<IndiaMap>, trouble: () => void, keepPlaces = 24) {
  const base = source(async () => (await files()).base, 4);
  const canopy = source(async () => (await files()).canopy, 6);
  const places = source(async () => (await files()).places, keepPlaces);

  /** Far from India there are no close tiles, so use a wider one. */
  async function land(z: number, x: number, y: number, everywhere: boolean) {
    const image = await tile(base, z, x, y);
    const steps = z - worldZoom;
    return image || !everywhere || steps <= 0 ? { image, steps: 0 }
      : { image: await tile(base, worldZoom, x >> steps, y >> steps), steps };
  }

  async function drawBase(z: number, x: number, y: number, current: TileView, everywhere = false) {
    const { trees, districts, colours } = current;
    const steps = Math.max(0, z - canopyZoom);
    const [{ image: ground, steps: groundSteps }, tree] = await Promise.all([land(z, x, y, everywhere),
      // Without tree cover the rest of the map is still right.
      trees ? tile(canopy, z - steps, x >> steps, y >> steps).catch(() => { trouble(); return null; }) : null]);
    if (!ground) return null;
    const ctx = canvas(size);
    let share: Uint8ClampedArray | undefined;
    if (tree) {
      drawWithin(ctx, tree, x, y, steps);
      share = ctx.getImageData(0, 0, size, size).data;
    }
    drawWithin(ctx, ground, x, y, groundSteps);
    const image = ctx.getImageData(0, 0, size, size);
    const { data } = image;
    const shades = Array.from({ length: 256 }, (_, packed) => {
      const india = (packed >> 4) / 15, other = (packed & 15) / 15;
      const sea = Math.max(0, 1 - india - other);
      return colours.sea.map((value, i) => value * sea + colours.land[i] * other + colours.india[i] * india);
    });
    const districtShare = districts ? z < 5 ? .13 : z < 7 ? .22 : .42 : 0;
    const stateShare = z < 7 ? .85 : .72;
    for (let i = 0; i < data.length; i += 4) {
      const green = share ? Math.min(1, share[i] / 175) * .78 : 0;
      const line = data[i + 1] ? data[i + 1] / 255 * stateShare : data[i + 2] / 255 * districtShare;
      const under = shades[data[i]];
      for (let c = 0; c < 3; c++) {
        const land = green ? mix(under[c], colours.tree[c], green) : under[c];
        data[i + c] = line ? mix(land, colours.line[c], line) : land;
      }
    }
    ctx.putImageData(image, 0, 0);
    return handOver(ctx.canvas);
  }

  /** Only the lines, to lie over a satellite picture. They keep their colour and get an edge, so they read on any ground. */
  async function drawLines(z: number, x: number, y: number, { districts, colours }: TileView) {
    const land = await tile(base, z, x, y);
    if (!land) return null;
    const line = canvas(size), ctx = canvas(size);
    line.drawImage(land, 0, 0);
    const image = line.getImageData(0, 0, size, size);
    const { data } = image;
    for (let i = 0; i < data.length; i += 4) data[i + 3] = Math.max(data[i + 1], districts ? data[i + 2] * .8 : 0);
    const draw = (colour: Rgb, places: readonly (readonly [number, number])[]) => {
      for (let i = 0; i < data.length; i += 4) [data[i], data[i + 1], data[i + 2]] = colour;
      line.putImageData(image, 0, 0);
      for (const [right, under] of places) ctx.drawImage(line.canvas, right, under);
    };
    ctx.globalAlpha = .24;
    draw(colours.edge, [[-4, 0], [4, 0], [0, -4], [0, 4], [-3, -3], [3, -3], [-3, 3], [3, 3]]);
    ctx.globalAlpha = 1;
    draw(colours.line, [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]);
    return handOver(ctx.canvas);
  }

  /** Colour each part of India by its state and district. Outside India, and without a colour, it stays clear. */
  async function drawPlaces(z: number, x: number, y: number, colourOf: (state: number, district: number) => Rgb | null, strength = 255, line?: Rgb) {
    const cells = await tile(places, z, x, y);
    if (!cells) return null;
    const ctx = canvas(placeSize);
    ctx.drawImage(cells, 0, 0);
    const image = ctx.getImageData(0, 0, placeSize, placeSize);
    const { data } = image;
    const row = placeSize * 4;
    // Later pixels still hold their codes. A coast has no line, so small islands stay in view.
    const meets = (i: number) => (i + 4) % row && data[i + 4] && data[i + 4] !== data[i] || data[i + row] && data[i + row] !== data[i];
    for (let i = 0; i < data.length; i += 4) {
      const colour = !data[i] ? null : line && meets(i) ? line : colourOf(data[i], data[i + 1] * 256 + data[i + 2]);
      if (colour) [data[i], data[i + 1], data[i + 2]] = colour;
      data[i + 3] = colour ? strength : 0;
    }
    ctx.putImageData(image, 0, 0);
    return handOver(ctx.canvas);
  }

  /** Quieten everything in India outside the chosen place. */
  function drawFocus(z: number, x: number, y: number, code: string, colour: Rgb) {
    const [kind, id] = code.split("-");
    const chosen = Number(id);
    return drawPlaces(z, x, y, (state, district) => (kind === "state" ? state : district) === chosen ? null : colour, 150);
  }

  return {
    drawBase, drawLines, drawFocus, drawPlaces,
    /** The state and district under a point. Zero means there is no record. */
    async placeAt(lng: number, lat: number) {
      const across = (lng + 180) / 360 * worldSize(placeZoom);
      const down = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * worldSize(placeZoom);
      const cells = await tile(places, placeZoom, Math.floor(across / placeSize), Math.floor(down / placeSize));
      if (!cells) return null;
      const ctx = canvas(1);
      ctx.drawImage(cells, -Math.floor(across % placeSize), -Math.floor(down % placeSize));
      const [state, high, low] = ctx.getImageData(0, 0, 1, 1).data;
      return state ? { state: String(state), district: high || low ? String(high * 256 + low) : null } : null;
    },
  };
}

export type IndiaTiles = ReturnType<typeof openIndiaMap>;
