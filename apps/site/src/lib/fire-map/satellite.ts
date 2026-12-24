/** S30 and L30 come from NASA at 30 m. S2 comes from Microsoft at 10 m.
 *  Esri has one detailed picture. Its date can be a day, a year or empty. */
export type Picture = { product: "S30" | "L30" | "S2" | "Esri"; date: string };
export type View = { west: number; south: number; east: number; north: number };
export type Quality = { covered: number; bright: number };

export const satelliteZoom = 9;
export const satelliteTileZoom = 12;
/** From this zoom a 10 m picture shows more than a 30 m one. */
export const sharpZoom = 11;
/** One pixel is about 9 m here, so a deeper tile would add nothing. */
export const sharpTileZoom = 13;
const planetary = "https://planetarycomputer.microsoft.com/api/";
const sharpCollection = "sentinel-2-l2a";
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

/** Ask only for a small box around the rounded position, so nearby views share one request. */
export function sharpSearch(lng: number, lat: number) {
  const [x, y] = [Number(lng.toFixed(1)), Number(lat.toFixed(1))];
  const box = [x - .05, y - .05, x + .05, y + .05].map(value => value.toFixed(2)).join(",");
  return `${planetary}stac/v1/search?${new URLSearchParams({ collections: sharpCollection, bbox: box, limit: "40",
    sortby: "-datetime", "filter-lang": "cql2-text", filter: "eo:cloud_cover<40",
    fields: "id,properties.datetime,-assets,-links,-geometry,-bbox" })}`;
}

export function readSharpPictures(response: unknown): Picture[] {
  const features = (response as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) throw new Error("Invalid picture list");
  const days = (features as { properties?: { datetime?: unknown } }[])
    .flatMap(({ properties }) => /^\d{4}-\d{2}-\d{2}(?=T)/.exec(String(properties?.datetime))?.[0] ?? []);
  return [...new Set(days)].sort().reverse().map(date => ({ product: "S2", date }));
}

/** One day is one long strip over India. The service gives it a short-lived name. */
export const sharpDay = (date: string) => ({ url: `${planetary}data/v1/mosaic/register`, body: {
  "filter-lang": "cql2-json",
  filter: { op: "and", args: [
    { op: "=", args: [{ property: "collection" }, sharpCollection] },
    { op: "t_intersects", args: [{ property: "datetime" }, { interval: [`${date}T00:00:00Z`, `${date}T23:59:59Z`] }] },
  ] },
  metadata: { type: "mosaic", assets: ["visual"], maxzoom: 14 },
} });

/** Size 1 is 256 pixels wide, size 2 is 512. */
export const sharpTileUrl = (name: string, z: number, x: number, y: number, size: 1 | 2) =>
  `${planetary}data/v1/mosaic/${encodeURIComponent(name)}/tiles/WebMercatorQuad/${z}/${x}/${y}@${size}x.webp`
  + `?collection=${sharpCollection}&assets=visual&asset_bidx=visual%7C1,2,3&nodata=0`;

/** A coarse tile covers the whole view, so one small download can check a picture. */
export function viewTiles(view: View, zoom: number, product: Picture["product"] = "S30") {
  // The sharp pictures have no tiles above zoom 9.
  const z = product === "S2" ? Math.max(9, Math.min(11, Math.floor(zoom) - 2)) : Math.max(5, Math.min(8, Math.floor(zoom) - 4));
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
