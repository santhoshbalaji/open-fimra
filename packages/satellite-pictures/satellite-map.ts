import { detailedCheck, detailedSource, detailedFrom, detailedTiles, detailedTileZoom, readDetailedDate } from "./detailed";
import { isClear, isFull, pictureQuality, pictureSearch, pictureTiles, readPictures, readSharpPictures, satelliteTileZoom, satelliteZoom,
  sharpDay, sharpSearch, sharpTileUrl, sharpTileZoom, sharpZoom, stillFits, viewTiles, type Picture, type Quality, type View } from "./satellite";

export const pictureDays = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
/** Esri knows only the year of some pictures, and nothing of others. */
export const pictureDate = (date: string) => date.length === 10 ? pictureDays.format(new Date(date)) : date || "Date not known";
type Found = { picture: Picture; result: Quality };
type Raster = { type: "raster"; tiles: string[]; tileSize: number; maxzoom: number };
/** The parts of a MapLibre map the pictures need. Each app passes its own map. */
export interface PictureMap {
  getBounds(): { getWest(): number; getSouth(): number; getEast(): number; getNorth(): number };
  getCenter(): { lng: number; lat: number };
  getZoom(): number;
  getLayer(id: string): unknown;
  getSource(id: string): unknown;
  addSource(id: string, source: Raster): unknown;
  addLayer(layer: { id: string; type: "raster"; source: string; minzoom: number; paint: { "raster-fade-duration": number } }, before?: string): unknown;
  removeLayer(id: string): unknown;
  removeSource(id: string): unknown;
  isSourceLoaded(id: string): boolean;
  on(type: "moveend" | "idle" | "error", listener: (event: unknown) => void): unknown;
}
/** MapLibre's addProtocol. */
export type PictureProtocol = (name: string, load: (request: { url: string }, abort: AbortController) => Promise<{ data: ImageBitmap }>) => void;
/** Esri's key works only on the site it was made for. */
let detailedKey = "";
const request = { credentials: "omit", referrerPolicy: "no-referrer" } as const;

function remember<T>(load: (url: string) => Promise<T>) {
  const results = new Map<string, Promise<T>>();
  return Object.assign((url: string) => {
    let result = results.get(url);
    if (!result) {
      result = load(url);
      results.set(url, result);
      result.catch(() => results.delete(url));
    }
    return result;
  }, { forget: (url: string) => results.delete(url) });
}

const unavailable = () => new Error("Satellite picture unavailable");

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Ask again when a service is busy or the connection breaks. A stop or a timeout ends it. */
async function persist(ask: () => Promise<Response>, waits = [1_500, 5_000]) {
  for (const wait of [...waits, 0]) {
    const response = await ask().catch(error => {
      if (error instanceof TypeError) return null;
      throw error;
    });
    if (response && response.status !== 429 && response.status < 500) return response;
    if (wait) await pause(wait);
  }
  throw unavailable();
}

async function fetchOk(url: string) {
  const response = await persist(() => fetch(url, { ...request, signal: AbortSignal.timeout(12_000) }));
  if (!response.ok) throw unavailable();
  return response;
}

export const listPictures = remember(async url => readPictures(await (await fetchOk(url)).json()));
export const listSharpPictures = remember(async url => readSharpPictures(await (await fetchOk(url)).json()));

const nameOf = remember(async date => {
  const { url, body } = sharpDay(date);
  const response = await persist(() => fetch(url, { ...request, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(12_000) }));
  const name = response.ok && (await response.json() as { searchid?: unknown }).searchid;
  if (typeof name !== "string") throw unavailable();
  return name;
});

/** The free service refuses tiles when many are asked for at once. */
const atOnce = 6;
let running = 0;
const waiting: (() => void)[] = [];
async function inTurn<T>(work: () => Promise<T>) {
  if (running < atOnce) running++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
/** One tile of a day, or null where the satellite did not look. */
async function sharpTile(date: string, z: number, x: number, y: number, size: 1 | 2, stop?: AbortSignal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const name = await nameOf(date);
    const response = await persist(() => inTurn(async () => {
      stop?.throwIfAborted();
      return fetch(sharpTileUrl(name, z, x, y, size),
        { ...request, signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(stop ? [stop] : [])]) });
    }), [5_000, 5_000, 5_000]);
    if (response.ok) return createImageBitmap(await response.blob());
    if (response.status !== 404) break;
    if (!/search id/i.test(await response.text())) return null;
    // The service has forgotten the name of this day.
    nameOf.forget(date);
  }
  throw unavailable();
}

const pixels = (image: ImageBitmap | null, size: number) => {
  const context = new OffscreenCanvas(image?.width ?? size, image?.height ?? size).getContext("2d", { willReadFrequently: true })!;
  if (image) context.drawImage(image, 0, 0);
  image?.close();
  return context;
};
const loadPixels = remember(async url => pixels(await createImageBitmap(await (await fetchOk(url)).blob()), 256));
const loadSharpPixels = remember(async key => {
  const [date, z, x, y, size] = key.split("/");
  return pixels(await sharpTile(date, Number(z), Number(x), Number(y), size === "2" ? 2 : 1), 256 * Number(size));
});

/** The key works only for our own address, so these requests must say where they come from. */
const fetchEsri = async (url: string) => {
  const response = await persist(() => fetch(url, { credentials: "omit", referrerPolicy: "origin", signal: AbortSignal.timeout(15_000) }));
  if (!response.ok) throw unavailable();
  return response;
};
const checkKey = remember(async url => { await fetchEsri(url); });
export const detailedReady = () => checkKey(detailedCheck(detailedKey));
const readSource = remember(async url => (await fetchOk(url)).json() as Promise<unknown>);
/** A picture without a known date is still worth showing. */
export const detailedPicture = async (lng: number, lat: number, tileZoom: number): Promise<Picture> => ({ product: "Esri",
  date: await readSource(detailedSource(lng, lat)).then(source => readDetailedDate(source, tileZoom)).catch(() => "") });
const loadDetailed = remember(async url => pixels(await createImageBitmap(await (await fetchEsri(url)).blob()), 256));

const tileUrl = (picture: Picture, z: number, x: number, y: number) =>
  (picture.product === "Esri" ? detailedTiles(detailedKey) : pictureTiles(picture)).replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));

const load = (picture: Picture, z: number, x: number, y: number, size = 1) =>
  picture.product === "S2" ? loadSharpPixels([picture.date, z, x, y, size].join("/"))
    : (picture.product === "Esri" ? loadDetailed : loadPixels)(tileUrl(picture, z, x, y));

/** A tile from NASA or Esri is 256 pixels wide, a sharp one 512. */
export const loadPictureTile = async (picture: Picture, z: number, x: number, y: number) => (await load(picture, z, x, y, 2)).canvas;

export async function qualityIn(picture: Picture, view: View, zoom: number) {
  return pictureQuality(await Promise.all(viewTiles(view, zoom, picture.product).map(async tile =>
    (await load(picture, tile.z, tile.x, tile.y)).getImageData(tile.left, tile.top, tile.width, tile.height).data)));
}

/** Move through the list until a picture is clear and fills the view. */
export async function findPicture(pictures: readonly Picture[], from: number, step: 1 | -1,
  quality: (picture: Picture) => Promise<Quality>, stopped = () => false) {
  let partial: Found | undefined;
  for (let index = from; index >= 0 && index < pictures.length; index += step) {
    const picture = pictures[index];
    const result = await quality(picture);
    if (stopped()) return;
    if (isFull(result)) return { picture, result };
    if (isClear(result) && result.covered > Math.max(.5, partial?.result.covered ?? 0)) partial = { picture, result };
  }
  return partial;
}

const same = (a: Picture | undefined, b: Picture | undefined) => a?.product === b?.product && a?.date === b?.date;

/** One picture on the map. It follows the view and keeps its date while that still fits. */
function follow(map: PictureMap, id: string, options: {
  from: number;
  search: (lng: number, lat: number) => string;
  list: (url: string) => Promise<Picture[]>;
  tiles: (picture: Picture) => { tiles: string[]; tileSize: number; maxzoom: number };
  below: () => string;
  /** Leave a picture that does not fill the view to the one below it. */
  full?: boolean;
}) {
  let pictures: Picture[] = [];
  let shown: Picture | undefined;
  let shownQuality: Quality = { covered: 0, bright: 0 };

  function quality(picture: Picture) {
    const bounds = map.getBounds();
    return qualityIn(picture, { west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() }, map.getZoom());
  }

  function clear() {
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
    shown = undefined;
  }

  function show({ picture, result }: Found) {
    shownQuality = result;
    if (same(picture, shown)) return;
    const next = options.tiles(picture);
    const source = map.getSource(id) as { setTiles(tiles: string[]): unknown } | undefined;
    if (source) source.setTiles(next.tiles);
    else {
      map.addSource(id, { type: "raster", ...next });
      // Keep the picture above the drawn land and below every observation.
      map.addLayer({ id, type: "raster", source: id, minzoom: options.from, paint: { "raster-fade-duration": 0 } }, options.below());
    }
    shown = picture;
  }

  async function find(from: number, step: 1 | -1, stopped: () => boolean) {
    const found = await findPicture(pictures, from, step, quality, stopped);
    return found && (!options.full || isFull(found.result)) ? found : undefined;
  }

  const place = () => pictures.findIndex(item => same(item, shown));
  return {
    id, clear, place,
    shown: () => shown,
    count: () => pictures.length,
    near: () => map.getZoom() >= options.from,
    /** Whether tiles of this picture are still on their way. */
    loading: () => Boolean(shown) && map.getZoom() >= options.from && !map.isSourceLoaded(id),
    /** Find the newest clear picture for this view. Say so when the one on the map does not do. */
    async update(stopped: () => boolean, searching: () => void) {
      if (shown) {
        const result = await quality(shown);
        if (stopped()) return;
        if (stillFits(result, shownQuality)) return show({ picture: shown, result });
      }
      searching();
      const { lng, lat } = map.getCenter();
      const next = await options.list(options.search(lng, lat));
      if (stopped()) return;
      pictures = next;
      const found = await find(0, 1, stopped);
      if (stopped()) return;
      if (found) show(found);
      else clear();
    },
    /** Go to the next clear picture on one side. */
    async move(step: 1 | -1, stopped: () => boolean) {
      const found = await find(place() + step, step, stopped);
      if (found && !stopped()) show(found);
      return Boolean(found);
    },
  };
}

/** Which picture the reader wants: the newest clear one, or the detailed one from Esri. */
export type Background = "map" | "latest" | "detailed";
export function readBackground(value: string | null, key: string): Background {
  return value === "satellite" ? "latest" : value === "detailed" && key ? "detailed" : "map";
}

export function bindSatellite(map: PictureMap, control: HTMLElement, { below = "density", changed, protocol, detailed: key = "" }: {
  below?: string;
  /** Esri's key, for the detailed picture. */
  detailed?: string;
  /** Called with the picture on top, or nothing when the drawn map is back. */
  changed?: (shown?: Picture) => void;
  /** With this, a 10 m picture lies over the one from NASA close in. */
  protocol?: PictureProtocol;
} = {}) {
  detailedKey = key;
  const choices = Array.from(control.querySelectorAll<HTMLInputElement>("input"));
  const details = control.querySelector<HTMLElement>("[data-satellite-details]")!;
  const [older, newer] = ["older", "newer"].map(name =>
    control.querySelector<HTMLButtonElement>(`[data-satellite-step=${name}]`)!);
  const steps = control.querySelector<HTMLElement>("[data-satellite-steps]")!;
  const date = control.querySelector<HTMLTimeElement>("time")!;
  const status = control.querySelector<HTMLElement>("[data-satellite-status]")!;
  const limit = control.querySelector<HTMLElement>("[data-satellite-limit]")!;
  let background: Background = "map";
  /** What is known of the detailed picture, while it is on the map. */
  let detailed: Picture | undefined;
  const usualLimit = limit.textContent;
  let token = 0;
  let told: Picture | undefined;
  let settle: ReturnType<typeof setTimeout>, soon: ReturnType<typeof setTimeout> | undefined;
  /** What each search is after, and what the last one came to. */
  const searches = new Map<string, string>();
  let result = "";

  // The boundaries are drawn again over a picture. Nothing may cover them.
  const lines = () => protocol && map.getLayer("lines") ? "lines" : below;
  const wide = follow(map, "satellite", { from: satelliteZoom, search: pictureSearch, list: listPictures,
    tiles: picture => ({ tiles: [pictureTiles(picture)], tileSize: 256, maxzoom: satelliteTileZoom }),
    below: () => map.getLayer("satellite-sharp") ? "satellite-sharp" : lines() });
  const sharp = protocol && follow(map, "satellite-sharp", { from: sharpZoom, search: sharpSearch, list: listSharpPictures, full: true,
    tiles: ({ date: day }) => ({ tiles: [`sentinel://${day}/{z}/{x}/{y}`], tileSize: 512, maxzoom: sharpTileZoom }), below: lines });
  protocol?.("sentinel", async ({ url }, { signal }) => {
    const [day, z, x, y] = url.slice("sentinel://".length).split("/");
    return { data: await sharpTile(day, Number(z), Number(x), Number(y), 2, signal) ?? await createImageBitmap(new ImageData(1, 1)) };
  });
  const detailedId = "satellite-detailed";
  function clearDetailed() {
    if (map.getLayer(detailedId)) map.removeLayer(detailedId);
    if (map.getSource(detailedId)) map.removeSource(detailedId);
    detailed = undefined;
  }
  function clearLatest() {
    wide.clear();
    sharp?.clear();
  }
  const top = () => sharp?.shown() ? sharp : wide;

  /** A ring turns beside the line while something is on its way. Quick work passes without a word. */
  function say(now = false) {
    // The first picture matters most. After that, the last search still open is the news.
    const working = detailed && !map.isSourceLoaded(detailedId) ? "Loading the picture." : (top().shown() ? undefined : searches.get(wide.id)) ?? [...searches.values()].at(-1)
      ?? (sharp?.loading() ? "Loading a sharper picture." : wide.loading() ? "Loading the picture." : "");
    if (working && !now && !status.hasAttribute("data-working")) {
      soon ??= setTimeout(say, 300, true);
      return;
    }
    clearTimeout(soon);
    soon = undefined;
    status.textContent = working || result;
    status.hidden = !status.textContent;
    status.toggleAttribute("data-working", Boolean(working));
  }

  function render() {
    // Far out, the pictures make way for the drawn map with its own lines and credit.
    const shown = wide.near() ? detailed ?? top().shown() : undefined;
    if (!same(shown, told)) changed?.(told = shown);
    steps.hidden = limit.hidden = !shown;
    older.hidden = newer.hidden = Boolean(detailed);
    limit.textContent = detailed ? "Not a recent picture. It does not show new fires." : usualLimit;
    say();
    if (!shown) return;
    if (shown.date) date.dateTime = shown.date;
    else date.removeAttribute("datetime");
    date.textContent = pictureDate(shown.date);
    if (detailed) return;
    // Focus stays on the button when the end of the list is reached.
    const position = top().place();
    older.setAttribute("aria-disabled", String(position < 0 || position === top().count() - 1));
    newer.setAttribute("aria-disabled", String(position <= 0));
  }

  /** Work for the view of now. A newer view takes over. */
  async function busy(work: (stopped: () => boolean) => Promise<string>) {
    const current = ++token;
    const stopped = () => current !== token;
    searches.clear();
    result = "";
    details.setAttribute("aria-busy", "true");
    const outcome = await work(stopped);
    if (stopped()) return;
    searches.clear();
    result = outcome;
    details.removeAttribute("aria-busy");
    render();
  }

  /** Esri has one picture for each place. Without it, the newest one is the next best. */
  async function showDetailed(stopped: () => boolean) {
    try {
      searches.set(detailedId, "Loading the picture.");
      say();
      await detailedReady();
      const { lng, lat } = map.getCenter();
      const level = Math.min(detailedTileZoom, Math.round(map.getZoom() + 1));
      const found = await detailedPicture(lng, lat, level);
      if (stopped()) return "";
      if (!map.getSource(detailedId)) {
        map.addSource(detailedId, { type: "raster", tiles: [detailedTiles(detailedKey)], tileSize: 256, maxzoom: detailedTileZoom });
        map.addLayer({ id: detailedId, type: "raster", source: detailedId, minzoom: satelliteZoom, paint: { "raster-fade-duration": 0 } }, lines());
      }
      detailed = found;
      clearLatest();
      return level < detailedFrom ? "Zoom in for more detail." : "";
    } catch {
      if (stopped()) return "";
      clearDetailed();
      return await follows(stopped) || "Detailed picture not available now. This is the latest one.";
    }
  }

  async function follows(stopped: () => boolean) {
    const close = sharp?.near() ? sharp : undefined;
    if (!close) sharp?.clear();
    const failed = new Set<string>();
    await Promise.all([wide, ...(close ? [close] : [])].map(async part => {
      try {
        await part.update(stopped, () => {
          searches.set(part.id, part === wide ? "Looking for a clear picture." : "Looking for a sharper picture.");
          render();
        });
      } catch {
        if (stopped()) return;
        failed.add(part.id);
        part.clear();
      }
      if (stopped()) return;
      searches.delete(part.id);
      render();
    }));
    if (!top().shown()) return failed.size ? "Satellite picture not available now." : "No clear picture found for this area.";
    if (!close || close.shown()) return "";
    return failed.has(close.id) ? "Sharper picture not available now." : "No clear sharper picture here.";
  }

  function update() {
    clearTimeout(settle);
    const near = wide.near();
    control.hidden = !near;
    details.hidden = background === "map";
    for (const choice of choices) choice.checked = readBackground(choice.value, detailedKey) === background;
    if (background !== "detailed") clearDetailed();
    if (background === "map") {
      token++;
      searches.clear();
      result = "";
      details.removeAttribute("aria-busy");
      clearLatest();
      render();
      return;
    }
    if (near) void busy(background === "detailed" ? showDetailed : follows);
    else render();
  }

  const move = (step: 1 | -1) => void busy(async stopped => {
    searches.set("step", step > 0 ? "Looking for an older picture." : "Looking for a newer picture.");
    say();
    try {
      if (await top().move(step, stopped)) return "";
      return step > 0 ? "No older clear picture found." : "No newer clear picture found.";
    } catch {
      return "This picture is not available now.";
    }
  });

  for (const [button, step] of [[older, 1], [newer, -1]] as const) {
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") !== "true") move(step);
    });
  }
  map.on("moveend", () => {
    clearTimeout(settle);
    settle = setTimeout(update, 250);
  });
  map.on("idle", () => { if (background !== "map") say(); });
  map.on("error", event => {
    const { sourceId } = event as { sourceId?: string };
    if (sourceId === detailedId) result = "Part of this picture could not be loaded.";
    else if (sharp && sourceId === sharp.id) result = "Part of the sharper picture could not load.";
    else if (sourceId === wide.id && !sharp?.shown()) result = "Part of this picture could not be loaded.";
    else return;
    say();
  });
  return {
    set(next: Background) {
      background = next;
      update();
    },
  };
}
