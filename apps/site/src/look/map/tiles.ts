import { addProtocol } from "maplibre-gl";
import type { PMTiles } from "pmtiles";
import type { IndiaMap } from "../../lib/fire-map/publication";

export type Rgb = readonly [number, number, number];
export interface MapColours { sea: Rgb; land: Rgb; india: Rgb; tree: Rgb; line: Rgb }
export interface TileView { trees: boolean; districts: boolean; colours: MapColours }

const size = 1024;
const canopyZoom = 10;
const placeZoom = 7;
const placeSize = 256;
const worldSize = (zoom: number) => 2 ** zoom * placeSize;

type Source = { archive: Promise<PMTiles>; recent: Map<string, Promise<ImageBitmap | null>>; keep: number };
const plain: ImageBitmapOptions = { colorSpaceConversion: "none", premultiplyAlpha: "none" };

function source(url: string, keep: number): Source {
  return { archive: import("pmtiles").then(({ PMTiles }) => new PMTiles(url)), recent: new Map(), keep };
}

/** Keep only a few decoded tiles, because each large one takes 4 MB. */
function tile({ archive, recent, keep }: Source, z: number, x: number, y: number) {
  const key = [z, x, y].join("/");
  const known = recent.get(key);
  if (known) return known;
  const task = archive.then(async file => {
    const found = await file.getZxy(z, x, y);
    return found ? createImageBitmap(new Blob([found.data], { type: "image/webp" }), plain) : null;
  });
  recent.set(key, task);
  task.catch(() => recent.delete(key));
  if (recent.size > keep) recent.delete(recent.keys().next().value!);
  return task;
}

function canvas(width: number, height = width) {
  return new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
}

const mix = (from: number, to: number, share: number) => from + (to - from) * share;

/** Draw the base map from two kinds of tile: land with its lines, and tree cover. */
export function openIndiaMap(files: IndiaMap, trouble: () => void) {
  const base = source(files.base, 4);
  const canopy = source(files.canopy, 6);
  const places = source(files.places, 24);
  let view: TileView | undefined;

  async function drawBase(z: number, x: number, y: number, current: TileView) {
    const { trees, districts, colours } = current;
    const steps = Math.max(0, z - canopyZoom);
    const [land, tree] = await Promise.all([tile(base, z, x, y),
      // Without tree cover the rest of the map is still right.
      trees ? tile(canopy, z - steps, x >> steps, y >> steps).catch(() => { trouble(); return null; }) : null]);
    if (!land) return null;
    const ctx = canvas(size);
    let share: Uint8ClampedArray | undefined;
    if (tree) {
      // Close in, use the part of the wider tree tile that this tile covers.
      const part = tree.width / 2 ** steps;
      const corner = 2 ** steps - 1;
      ctx.drawImage(tree, (x & corner) * part, (y & corner) * part, part, part, 0, 0, size, size);
      share = ctx.getImageData(0, 0, size, size).data;
    }
    ctx.drawImage(land, 0, 0);
    const image = ctx.getImageData(0, 0, size, size);
    const { data } = image;
    const ground = Array.from({ length: 256 }, (_, packed) => {
      const india = (packed >> 4) / 15, other = (packed & 15) / 15;
      const sea = Math.max(0, 1 - india - other);
      return colours.sea.map((value, i) => value * sea + colours.land[i] * other + colours.india[i] * india);
    });
    const districtShare = districts ? z < 5 ? .13 : z < 7 ? .22 : .42 : 0;
    const stateShare = z < 7 ? .85 : .72;
    for (let i = 0; i < data.length; i += 4) {
      const green = share ? Math.min(1, share[i] / 175) * .78 : 0;
      const line = data[i + 1] ? data[i + 1] / 255 * stateShare : data[i + 2] / 255 * districtShare;
      const under = ground[data[i]];
      for (let c = 0; c < 3; c++) {
        const land = green ? mix(under[c], colours.tree[c], green) : under[c];
        data[i + c] = line ? mix(land, colours.line[c], line) : land;
      }
    }
    ctx.putImageData(image, 0, 0);
    return ctx.canvas.transferToImageBitmap();
  }

  /** Only the lines, to lie over a satellite picture. */
  async function drawLines(z: number, x: number, y: number, current: TileView) {
    const land = await tile(base, z, x, y);
    if (!land) return null;
    const ctx = canvas(size);
    ctx.drawImage(land, 0, 0);
    const image = ctx.getImageData(0, 0, size, size);
    const { data } = image;
    for (let i = 0; i < data.length; i += 4) {
      const line = Math.max(data[i + 1] * .9, current.districts ? data[i + 2] * .6 : 0);
      data[i] = data[i + 1] = data[i + 2] = 255;
      data[i + 3] = line;
    }
    ctx.putImageData(image, 0, 0);
    return ctx.canvas.transferToImageBitmap();
  }

  /** Quieten everything in India outside the chosen place. */
  async function drawFocus(z: number, x: number, y: number, code: string, colour: Rgb) {
    const cells = await tile(places, z, x, y);
    if (!cells) return null;
    const ctx = canvas(placeSize);
    ctx.drawImage(cells, 0, 0);
    const image = ctx.getImageData(0, 0, placeSize, placeSize);
    const { data } = image;
    const [kind, id] = code.split("-");
    const chosen = Number(id);
    for (let i = 0; i < data.length; i += 4) {
      const here = kind === "state" ? data[i] : data[i + 1] * 256 + data[i + 2];
      const outside = data[i] > 0 && here !== chosen;
      [data[i], data[i + 1], data[i + 2]] = colour;
      data[i + 3] = outside ? 150 : 0;
    }
    ctx.putImageData(image, 0, 0);
    return ctx.canvas.transferToImageBitmap();
  }

  addProtocol("fimra", async ({ url }) => {
    const [kind, , z, x, y] = url.slice("fimra://".length).split("/");
    const [zoom, column, row] = [z, x, y].map(Number);
    const picture = view && (kind === "base" ? await drawBase(zoom, column, row, view)
      : kind === "lines" ? await drawLines(zoom, column, row, view)
      : await drawFocus(zoom, column, row, kind, view.colours.india));
    return { data: picture ?? await createImageBitmap(new ImageData(1, 1)) };
  });

  let revision = 0;
  return {
    /** Tile addresses change with the view, so the map draws them again. */
    set(next: TileView) {
      view = next;
      return ++revision;
    },
    tiles: (kind: string) => [`fimra://${kind}/${revision}/{z}/{x}/{y}`],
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
