import { latLngToCell } from "h3-js";
import type { RampStep } from "../map-symbols";
import { ageHours, hour, type HotspotFeature } from "./publication";

export const nationalBounds: [[number, number], [number, number]] = [[67, 6.3], [98, 37]];
export const nationalPadding = () => ({ top: 42, left: 16, right: 16,
  bottom: matchMedia("(width < 768px)").matches ? 12 : 112 });
export const placePadding = () => matchMedia("(width < 768px)").matches
  ? { top: 72, left: 16, right: 16, bottom: Math.min(300, Math.round(innerHeight * .32)) }
  : { top: 52, left: 40, right: 64, bottom: 112 };
export const pointZoom = 6.4;
export const maxZoom = 13;
export const layers = ["density", "hotspots", "hillshade", "tree"] as const;
export type Layer = typeof layers[number];
export type Camera = { lng: number; lat: number; zoom: number };
export type Cell = { id: string; total: number; other: number };
export const pointCell = (point: HotspotFeature, resolution: number) =>
  latLngToCell(point.geometry.coordinates[1], point.geometry.coordinates[0], resolution);
export const cameraBounds: [[number, number], [number, number]] = [[45, -6], [120, 50]];

export function ageIndex(observedAt: string, cutoff: number): RampStep {
  const hours = (cutoff - Date.parse(observedAt)) / hour;
  return Math.max(0, ageHours.findLastIndex(start => hours >= start)) as RampStep;
}
