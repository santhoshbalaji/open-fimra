import type { Map as MapLibreMap, RasterTileSource } from "maplibre-gl";
import { isClear, isFull, pictureQuality, pictureSearch, pictureTiles, readPictures, satelliteTileZoom, satelliteZoom,
  stillFits, viewTiles, type Picture, type Quality, type View } from "./satellite";

export const pictureDays = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
type Found = { picture: Picture; result: Quality };
const layer = "satellite";
const request = { credentials: "omit", referrerPolicy: "no-referrer" } as const;

function remember<T>(load: (url: string) => Promise<T>) {
  const results = new Map<string, Promise<T>>();
  return (url: string) => {
    let result = results.get(url);
    if (!result) {
      result = load(url);
      results.set(url, result);
      result.catch(() => results.delete(url));
    }
    return result;
  };
}

async function fetchOk(url: string) {
  const response = await fetch(url, { ...request, signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error("Satellite picture unavailable");
  return response;
}

export const listPictures = remember(async url => readPictures(await (await fetchOk(url)).json()));
const loadPixels = remember(async url => {
  const image = await createImageBitmap(await (await fetchOk(url)).blob());
  const context = new OffscreenCanvas(image.width, image.height).getContext("2d", { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  image.close();
  return context;
});

const tileUrl = (picture: Picture, z: number, x: number, y: number) =>
  pictureTiles(picture).replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));

export const loadPictureTile = async (picture: Picture, z: number, x: number, y: number) =>
  (await loadPixels(tileUrl(picture, z, x, y))).canvas;

export async function qualityIn(picture: Picture, view: View, zoom: number) {
  return pictureQuality(await Promise.all(viewTiles(view, zoom).map(async tile =>
    (await loadPixels(tileUrl(picture, tile.z, tile.x, tile.y))).getImageData(tile.left, tile.top, tile.width, tile.height).data)));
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

export function bindSatellite(map: MapLibreMap, control: HTMLElement, below = "density", changed?: (shown: boolean) => void) {
  const choices = Array.from(control.querySelectorAll<HTMLInputElement>("input"));
  const details = control.querySelector<HTMLElement>("[data-satellite-details]")!;
  const [older, newer] = ["older", "newer"].map(name =>
    control.querySelector<HTMLButtonElement>(`[data-satellite-step=${name}]`)!);
  const steps = control.querySelector<HTMLElement>("[data-satellite-steps]")!;
  const date = control.querySelector<HTMLTimeElement>("time")!;
  const status = control.querySelector<HTMLElement>("[data-satellite-status]")!;
  const limit = control.querySelector<HTMLElement>("[data-satellite-limit]")!;
  let enabled = false;
  let pictures: Picture[] = [];
  let shown: Picture | undefined;
  let shownQuality: Quality = { covered: 0, bright: 0 };
  let token = 0;
  let settle: ReturnType<typeof setTimeout>;

  function quality(picture: Picture) {
    const bounds = map.getBounds();
    return qualityIn(picture, { west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() }, map.getZoom());
  }

  function clear() {
    if (map.getLayer(layer)) map.removeLayer(layer);
    if (map.getSource(layer)) map.removeSource(layer);
    shown = undefined;
    changed?.(false);
  }

  function show(picture: Picture, result: Quality) {
    const tiles = [pictureTiles(picture)];
    const source = map.getSource<RasterTileSource>(layer);
    if (source) source.setTiles(tiles);
    else {
      map.addSource(layer, { type: "raster", tiles, tileSize: 256, maxzoom: satelliteTileZoom });
      // Keep the picture above the drawn land and below every observation.
      map.addLayer({ id: layer, type: "raster", source: layer, minzoom: satelliteZoom,
        paint: { "raster-fade-duration": 0 } }, below);
    }
    shown = picture;
    shownQuality = result;
    changed?.(true);
  }

  function render(message = "") {
    const position = shown ? pictures.findIndex(item => item.product === shown!.product && item.date === shown!.date) : -1;
    status.textContent = message;
    status.hidden = !message;
    steps.hidden = limit.hidden = !shown;
    if (!shown) return;
    date.dateTime = shown.date;
    date.textContent = pictureDays.format(new Date(shown.date));
    // Focus stays on the button when the end of the list is reached.
    older.setAttribute("aria-disabled", String(position < 0 || position === pictures.length - 1));
    newer.setAttribute("aria-disabled", String(position <= 0));
  }

  const find = (from: number, step: 1 | -1, current: number) => findPicture(pictures, from, step, quality, () => current !== token);

  async function run(work: (current: number) => Promise<Found | undefined>, none: string) {
    const current = ++token;
    details.setAttribute("aria-busy", "true");
    if (!shown) render("Looking for a clear picture.");
    try {
      const found = await work(current);
      if (current !== token) return;
      if (found) {
        if (found.picture !== shown) show(found.picture, found.result);
        render();
      } else render(none);
    } catch {
      if (current !== token) return;
      clear();
      render("Satellite picture not available now.");
    } finally {
      if (current === token) details.removeAttribute("aria-busy");
    }
  }

  function update() {
    clearTimeout(settle);
    const near = map.getZoom() >= satelliteZoom;
    control.hidden = !near;
    details.hidden = !enabled;
    for (const choice of choices) choice.checked = (choice.value === layer) === enabled;
    if (!enabled) {
      token++;
      clear();
      return;
    }
    if (!near) return;
    void run(async current => {
      if (shown) {
        const result = await quality(shown);
        if (current !== token) return;
        if (stillFits(result, shownQuality)) return { picture: shown, result };
      }
      const { lng, lat } = map.getCenter();
      const next = await listPictures(pictureSearch(lng, lat));
      if (current !== token) return;
      pictures = next;
      const found = await find(0, 1, current);
      if (!found && current === token) clear();
      return found;
    }, "No clear picture found for this area.");
  }

  function move(step: 1 | -1) {
    const position = pictures.findIndex(item => item.product === shown?.product && item.date === shown?.date);
    if (position < 0) return;
    const none = step > 0 ? "No older clear picture found." : "No newer clear picture found.";
    void run(current => find(position + step, step, current), none);
  }

  for (const [button, step] of [[older, 1], [newer, -1]] as const) {
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") !== "true") move(step);
    });
  }
  map.on("moveend", () => {
    clearTimeout(settle);
    settle = setTimeout(update, 250);
  });
  map.on("error", event => {
    if ((event as { sourceId?: string }).sourceId === layer) render("Part of this picture could not be loaded.");
  });
  return {
    set(next: boolean) {
      enabled = next;
      update();
    },
  };
}
