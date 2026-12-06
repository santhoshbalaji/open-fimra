import { cameraBounds } from "./map-view";

export type MapBounds = [[number, number], [number, number]];

export function boundsFromHash(hash: string): MapBounds | undefined {
  const parts = new URLSearchParams(hash.replace(/^#/, "")).get("bbox")?.split(",");
  if (parts?.length !== 4 || !parts.every(part => part.trim() && Number.isFinite(Number(part)))) return;
  const [west, south, east, north] = parts.map(Number);
  const [[minLng, minLat], [maxLng, maxLat]] = cameraBounds;
  if (west < minLng || east > maxLng || south < minLat || north > maxLat || west >= east || south >= north) return;
  return [[west, south], [east, north]];
}
