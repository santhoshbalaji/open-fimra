import { cameraBounds } from "./map-camera";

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
