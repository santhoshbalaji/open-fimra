import type { Position } from "geojson";
import { mapHost, publication } from "../fire-map/config";
import { pageHref } from "../pages";
import type { Outline } from "./data";

export type Bounds = [number, number, number, number];
const toRadians = Math.PI / 180;
const earthRadiusKm = 6371;

export function polygons(shape: Outline) {
  return shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;
}

export function outlineArea(shape: Outline) {
  const ringArea = (ring: Position[]) => Math.abs(ring.reduce((area, [lon, lat], index) => {
    const [nextLon, nextLat] = ring[(index + 1) % ring.length];
    return area + (nextLon - lon) * toRadians * (Math.sin(lat * toRadians) + Math.sin(nextLat * toRadians));
  }, 0)) * earthRadiusKm ** 2 / 2;
  return polygons(shape).reduce((area, [outer, ...holes]) => area + ringArea(outer)
    - holes.reduce((sum, hole) => sum + ringArea(hole), 0), 0);
}

export function extent(shapes: Outline[]): Bounds | undefined {
  const patch: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const shape of shapes) for (const polygon of polygons(shape)) for (const ring of polygon) {
    for (const [lon, lat] of ring) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      patch[0] = Math.min(patch[0], lon);
      patch[1] = Math.min(patch[1], lat);
      patch[2] = Math.max(patch[2], lon);
      patch[3] = Math.max(patch[3], lat);
    }
  }
  return patch.every(Number.isFinite) ? patch : undefined;
}

/** The Fire Map, opened on the same area as the picture. */
export function fireMapHref(longitude: number, latitude: number, span: number) {
  const zoom = Math.max(2, Math.min(13, Math.log2(360 / span)));
  const url = new URL((!publication && mapHost) || pageHref("map"), location.href);
  url.searchParams.set("view", [longitude.toFixed(4), latitude.toFixed(4), zoom.toFixed(2)].join(","));
  return url.href;
}
