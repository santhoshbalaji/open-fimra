import { directions } from "./numbers.ts";

export interface Hospital { name: string; kind: string; at: readonly [number, number] }
export interface NearHospital extends Hospital { km: number; direction: string }

const radians = Math.PI / 180;
/** Straight-line kilometres on a small area, east and north of the start. */
function offset([lon, lat]: readonly [number, number], to: readonly [number, number]) {
  return [(to[0] - lon) * Math.cos((lat + to[1]) / 2 * radians) * 111.2, (to[1] - lat) * 111.2];
}

export const farthestKm = 50;

/** The three nearest hospitals on the list, or none when every one is far away. */
export function nearestHospitals(at: readonly [number, number], hospitals: readonly Hospital[]): NearHospital[] {
  return hospitals.map(hospital => {
    const [east, north] = offset(at, hospital.at);
    return { ...hospital, km: Math.hypot(east, north), direction: directions((Math.atan2(east, north) / radians + 360) % 360, 0) };
  }).filter(({ km }) => km <= farthestKm).sort((a, b) => a.km - b.km).slice(0, 3);
}

/** The keys of the tiles that can hold a hospital close enough to matter. */
export function hospitalTiles([lon, lat]: readonly [number, number], degrees: number) {
  const north = farthestKm / 111.2, east = north / Math.cos(lat * radians);
  const steps = (middle: number, room: number) => {
    const first = Math.floor((middle - room) / degrees), last = Math.floor((middle + room) / degrees);
    return Array.from({ length: last - first + 1 }, (_, step) => (first + step) * degrees);
  };
  return steps(lat, north).flatMap(row => steps(lon, east).map(column => `${row}-${column}`));
}
