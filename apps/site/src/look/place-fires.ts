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

/** About 100 metres, because one satellite pixel is 375 metres wide or more. */
export const nearPosition = ([longitude, latitude]: readonly [number, number]) =>
  `${latitude.toFixed(3)}° N, ${longitude.toFixed(3)}° E`;
