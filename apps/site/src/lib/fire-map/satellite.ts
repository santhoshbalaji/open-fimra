export type Picture = { product: "S30" | "L30"; date: string };
export type View = { west: number; south: number; east: number; north: number };
export type Quality = { covered: number; bright: number };

export const satelliteZoom = 9;
export const satelliteTileZoom = 12;
const layers = { HLSS30: "S30", HLSL30: "L30" } as const;
const tilePixels = 256;

export function pictureTiles({ product, date }: Picture) {
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/HLS_${product}_Nadir_BRDF_Adjusted_Reflectance/default/${date}/GoogleMapsCompatible_Level12/{z}/{y}/{x}.png`;
}

/** Round the position so that nearby views share one request. */
export function pictureSearch(lng: number, lat: number) {
  const query = new URLSearchParams({ version: "2.0", point: `${lng.toFixed(1)},${lat.toFixed(1)}`,
    cloud_cover: "0,10", sort_key: "-start_date", page_size: "12" });
  for (const name of Object.keys(layers)) query.append("short_name", name);
  return `https://cmr.earthdata.nasa.gov/search/granules.json?${query}`;
}

export function readPictures(response: unknown): Picture[] {
  const entries = (response as { feed?: { entry?: unknown } } | null)?.feed?.entry;
  if (!Array.isArray(entries)) throw new Error("Invalid picture list");
  const pictures = new Map<string, Picture>();
  for (const { title, time_start: start } of entries as { title?: unknown; time_start?: unknown }[]) {
    const product = /^HLS\.([SL]30)\./.exec(String(title))?.[1] as Picture["product"] | undefined;
    const date = /^\d{4}-\d{2}-\d{2}(?=T)/.exec(String(start))?.[0];
    if (product && date) pictures.set(product + date, { product, date });
  }
  return Array.from(pictures.values()).sort((a, b) => b.date.localeCompare(a.date));
}

/** A coarse tile covers the whole view, so one small download can check a picture. */
export function viewTiles(view: View, zoom: number) {
  const z = Math.max(5, Math.min(8, Math.floor(zoom) - 4));
  const size = 2 ** z * tilePixels;
  const x = (lng: number) => (lng + 180) / 360 * size;
  const y = (lat: number) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * size;
  const [left, right] = [Math.floor(x(view.west)), Math.ceil(x(view.east))];
  const [top, bottom] = [Math.floor(y(view.north)), Math.ceil(y(view.south))];
  const tiles = [];
  for (let row = Math.floor(top / tilePixels); row * tilePixels < bottom; row++) {
    for (let column = Math.floor(left / tilePixels); column * tilePixels < right; column++) {
      const startX = Math.max(left - column * tilePixels, 0);
      const startY = Math.max(top - row * tilePixels, 0);
      tiles.push({ z, x: column, y: row, left: startX, top: startY,
        width: Math.min(right - column * tilePixels, tilePixels) - startX,
        height: Math.min(bottom - row * tilePixels, tilePixels) - startY });
    }
  }
  return tiles;
}

export function pictureQuality(samples: Uint8ClampedArray[]): Quality {
  let pixels = 0, covered = 0, bright = 0;
  for (const data of samples) {
    for (let i = 0; i < data.length; i += 4) {
      pixels++;
      if (data[i + 3] < 128) continue;
      covered++;
      if (.299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2] >= 170) bright++;
    }
  }
  return { covered: pixels ? covered / pixels : 0, bright: covered ? bright / covered : 0 };
}

export const isClear = ({ bright }: Quality) => bright <= .05;
/** Keep a chosen date while the user pans, unless it leaves a gap or cloud hides much of the view. */
export const stillFits = (quality: Quality, before: Quality) =>
  quality.covered >= Math.min(.98, before.covered) && quality.bright <= .3;
export const isFull = (quality: Quality) => quality.covered >= .98 && isClear(quality);
