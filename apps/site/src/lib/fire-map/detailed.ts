/** Esri's detailed picture is a patchwork of older pictures, most of them sharp enough to show a house. */
const styles = "https://basemapstyles-api.arcgis.com/arcgis/rest/services/styles/v2/styles/arcgis/imagery/standard";
const tiles = "https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile";
const citations = "https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/4/query";
/** Deeper tiles are missing in much of India. */
export const detailedTileZoom = 18;
/** Below this level the tiles are a coarse picture of the whole world. */
export const detailedFrom = 12;
/** Streets and single buildings fill the view here. */
export const detailedZoom = 16;

/** Esri answers this only while the key is valid, comes from our site and has free tiles left. */
export const detailedCheck = (key: string) => `${styles}?${new URLSearchParams({ token: key })}`;
/** Without a blank tile, a missing one is an error and not a grey square. */
export const detailedTiles = (key: string) => `${tiles}/{z}/{y}/{x}?blankTile=false&token=${encodeURIComponent(key)}`;

/** Ask when the picture at a point was taken. About 100 m is close enough, so nearby views share one request. */
export const detailedSource = (lng: number, lat: number) => `${citations}?${new URLSearchParams({ f: "json",
  geometry: `${lng.toFixed(3)},${lat.toFixed(3)}`, geometryType: "esriGeometryPoint", inSR: "4326",
  outFields: "SRC_DATE,MinMapLevel,MaxMapLevel", returnGeometry: "false" })}`;

/** The day, or only the year where Esri knows no more, for the tiles of this zoom. */
export function readDetailedDate(response: unknown, tileZoom: number): string {
  const features = (response as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) throw new Error("Invalid picture source");
  const used = (features as { attributes?: Record<string, unknown> }[]).map(({ attributes }) => attributes ?? {})
    .find(({ MinMapLevel: from, MaxMapLevel: to }) => Number(from) <= tileZoom && tileZoom <= Number(to));
  const [, year, month, day] = /^(20\d{2})([01]\d)([0-3]\d)$/.exec(String(used?.SRC_DATE)) ?? [];
  if (!year) return "";
  return month + day === "0101" ? year : `${year}-${month}-${day}`;
}
