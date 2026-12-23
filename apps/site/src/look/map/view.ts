import type { FireGroup } from "../../lib/fire-map/publication";

export type Bounds = [west: number, south: number, east: number, north: number];
export interface Labels {
  states: [code: number, name: string, lng: number, lat: number][];
  districts: [code: number, name: string, lng: number, lat: number, state: number][];
}
export interface Mark { group: FireGroup; count: number; age: 0 | 1 | 2 }
export const india: Bounds = [68, 6.5, 97.5, 37.2];
/** From here on, a group shows as an outline with its hotspots inside. */
export const closeZoom = 9.6;
