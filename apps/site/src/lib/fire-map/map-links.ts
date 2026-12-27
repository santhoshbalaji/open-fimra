import { cameraBounds } from "./map-camera";
import { openAreas } from "../portal/areas";
import { initialDataBytes, type PublishedVersion } from "./publication";

export type MapBounds = [[number, number], [number, number]];

export function boundsFromHash(hash: string): MapBounds | undefined {
  const parts = new URLSearchParams(hash.replace(/^#/, "")).get("bbox")?.split(",");
  if (parts?.length !== 4 || !parts.every(part => part.trim() && Number.isFinite(Number(part)))) return;
  return validBounds(parts.map(Number));
}

function validBounds(values: readonly number[]): MapBounds | undefined {
  if (!Array.isArray(values) || values.length !== 4 || !values.every(Number.isFinite)) return;
  const [west, south, east, north] = values;
  const [[minLng, minLat], [maxLng, maxLat]] = cameraBounds;
  if (minLng <= west && west < east && east <= maxLng && minLat <= south && south < north && north <= maxLat) {
    return [[west, south], [east, north]];
  }
}

export async function resolveMapBounds(hash: string, version?: PublishedVersion) {
  const bounds = boundsFromHash(hash);
  if (bounds || !version) return bounds;
  const code = new URLSearchParams(hash.replace(/^#/, "")).get("place");
  if (!code || !/^[1-9]\d{0,9}$/.test(code)) return;
  try {
    const areas = await openAreas(version);
    const state = areas.index.states.find(place => place.lgd_code === code);
    const place = state ?? (await areas.shard(code.slice(0, 2))).find(place => place.lgd_code === code);
    if (!place) return;
    const published = place.map_bounds && validBounds(place.map_bounds);
    if (published) return published;

    // Legacy indexes contain names and codes only. Recent points can still frame the activity for that place.
    if (version.snapshot.map_budget.points_24h_gzip_bytes > initialDataBytes) return;
    const field = state ? "state_lgd_code" : "district_lgd_code";
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const { properties, geometry } of await version.dayPoints("points")) {
      if (properties[field] !== code) continue;
      const [lng, lat] = geometry.coordinates;
      west = Math.min(west, lng);
      south = Math.min(south, lat);
      east = Math.max(east, lng);
      north = Math.max(north, lat);
    }
    return validBounds([west - .2, south - .2, east + .2, north + .2]);
  } catch {
    // An older or missing area index leaves the national view usable.
  }
}
