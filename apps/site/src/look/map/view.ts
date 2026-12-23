import type { Position } from "geojson";
import type { FireGroup } from "../../lib/fire-map/publication";
import { displayPlace } from "../../lib/portal/areas";

export type Bounds = [west: number, south: number, east: number, north: number];
export interface Labels {
  states: [code: number, name: string, lng: number, lat: number][];
  districts: [code: number, name: string, lng: number, lat: number, state: number][];
}
export interface Mark { group: FireGroup; count: number; age: 0 | 1 | 2 }
export const india: Bounds = [68, 6.5, 97.5, 37.2];
/** From here on, a group shows as an outline with its hotspots inside. */
export const closeZoom = 9.6;
/** The outline for the chosen time. A day seen only by a coarse sensor has none. */
export const outlineFor = (group: FireGroup, day: boolean) => day && group.day?.lon !== undefined ? group.day.outline : group.outline;
export const shortName = (name: string) => displayPlace(name).replace(" and ", " & ");

/** Leave ground around the points, so the picture shows where they are. */
export function roomAround(points: readonly Position[]): Bounds {
  const [xs, ys] = [0, 1].map(axis => points.map(point => point[axis]));
  const [west, east] = [Math.min(...xs), Math.max(...xs)];
  const around = Math.max(.012, (east - west) * .8);
  return [west - around, Math.min(...ys) - around, east + around, Math.max(...ys) + around];
}

export function ageAt(cutoff: number, date: string) {
  const hours = (cutoff - Date.parse(date)) / 3_600_000;
  return hours < 24 ? 0 : hours < 72 ? 1 : 2;
}

/** One entry of the key under a map. */
export function keyItem(kind: string, label: string) {
  const item = document.createElement("span");
  const dot = document.createElement("i");
  dot.className = kind;
  item.append(dot, label);
  return item;
}
export const noSeasonMarks = "Choose 24 hours or 7 days to see hotspots on the map";
