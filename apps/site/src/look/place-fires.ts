import type { FireGroup } from "../lib/fire-map/publication";
import type { SeenAgain } from "./seen-again";

/** One possible fire, from its marks of the last seven days. */
export interface PlaceFire {
  id: string;
  /** Without a record of the fire, the row opens its mark on the map. */
  event?: string;
  last: number;
  position: readonly [longitude: number, latitude: number];
  hotspots: number;
  large: boolean;
  again: boolean;
}

/**
 * The fires with a mark in a place. A fire can cross into another district, so the number, the time and the
 * position are those of the whole fire. The newest is first, then the one with the most hotspots.
 */
export function placeFires(groups: readonly FireGroup[], again: readonly SeenAgain[], inPlace: (group: FireGroup) => boolean): PlaceFire[] {
  const known = new Map(again.map(fire => [fire.id, fire]));
  const fires = new Map<string, PlaceFire>(), here = new Set<string>();
  for (const group of groups) {
    if (group.steady) continue;
    const id = group.event ?? group.id, last = Date.parse(group.last), seen = known.get(id);
    const fire = fires.get(id) ?? { id, event: group.event, last, position: [group.lon, group.lat], hotspots: 0, large: seen?.large ?? false, again: Boolean(seen) };
    if (last > fire.last) Object.assign(fire, { last, position: [group.lon, group.lat] });
    fire.hotspots += group.hotspots;
    fire.large ||= Boolean(group.large);
    fires.set(id, fire);
    if (inPlace(group)) here.add(id);
  }
  return [...fires.values()].filter(fire => here.has(fire.id))
    .sort((a, b) => b.last - a.last || b.hotspots - a.hotspots || a.id.localeCompare(b.id));
}

/** Count the large fires by place since a time. A fire with several marks counts once, where it was last seen. */
export function largeFires(groups: readonly FireGroup[], since: number, placeOf: (group: FireGroup) => string | undefined) {
  const newest = new Map<string, FireGroup>();
  for (const group of groups) {
    if (group.steady || !group.large || Date.parse(group.last) < since) continue;
    const id = group.event ?? group.id, other = newest.get(id);
    if (!other || Date.parse(group.last) > Date.parse(other.last)) newest.set(id, group);
  }
  const counts = new Map<string | undefined, number>();
  for (const group of newest.values()) counts.set(placeOf(group), (counts.get(placeOf(group)) ?? 0) + 1);
  return counts;
}

/** About 100 metres, because one satellite pixel is 375 metres wide or more. */
export const nearPosition = ([longitude, latitude]: readonly [number, number]) =>
  `${latitude.toFixed(3)}° N, ${longitude.toFixed(3)}° E`;
