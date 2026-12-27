import type { FireGroup } from "../../lib/fire-map/publication";
import { directions } from "../numbers";

export type Spot = readonly [lng: number, lat: number];
/** How well the device knows where it is, in kilometres. */
export interface Here { spot: Spot; within: number }
const radians = (degrees: number) => degrees * Math.PI / 180;

export function kilometres([lng1, lat1]: Spot, [lng2, lat2]: Spot) {
  const a = Math.sin(radians(lat2 - lat1) / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(radians(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

/** Say how far and which way, for example "18 km north-east". Satellite pixels do not support a finer distance. */
export function wayTo(from: Spot, to: Spot) {
  const away = kilometres(from, to);
  if (away < 1) return "Within 1 km";
  const east = radians(to[0] - from[0]) * Math.cos(radians((from[1] + to[1]) / 2)), north = radians(to[1] - from[1]);
  return `${Math.round(away)} km ${directions((Math.atan2(east, north) * 180 / Math.PI + 360) % 360, 0)}`;
}

/** Find the closest possible fire. Places that are hot all year are not fires. */
export function nearestFire<T extends Pick<FireGroup, "lon" | "lat" | "steady">>(from: Spot, groups: readonly T[]) {
  const away = (group: T) => kilometres(from, [group.lon, group.lat]);
  return groups.filter(group => !group.steady).reduce<T | undefined>((best, group) =>
    best && away(best) <= away(group) ? best : group, undefined);
}

const problems: Record<number, string> = {
  1: "Your browser did not share your location. You can allow it in the browser’s settings, or choose a state on the map.",
  3: "Finding your location took too long. Try again.",
};

/** Ask the browser once. It asks the person first. */
export function locate() {
  return new Promise<Here>((resolve, reject) => {
    const failed = (code: number) => reject(new Error(problems[code] ?? "Your location is not available on this device."));
    if (!navigator.geolocation) return failed(2);
    navigator.geolocation.getCurrentPosition(({ coords }) =>
      resolve({ spot: [coords.longitude, coords.latitude], within: coords.accuracy / 1000 }), ({ code }) => failed(code),
      { enableHighAccuracy: false, timeout: 15_000, maximumAge: 600_000 });
  });
}
