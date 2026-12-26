import type { FireGroup, HotspotFeature } from "../../lib/fire-map/publication";

export interface Behind { event: string; hotspots: number; last?: string; district?: string }

/** Sort the hotspots of a mark by the fire record that holds each one. The newest fire comes first. */
export function sortBehind(members: readonly string[], events: readonly (string | undefined)[], points: readonly HotspotFeature[]) {
  const known = new Map(points.map(({ properties }) => [properties.hotspot_id, properties]));
  const fires = new Map<string, Behind>();
  members.forEach((id, i) => {
    const event = events[i];
    if (!event) return;
    const fire = fires.get(event) ?? { event, hotspots: 0 };
    fires.set(event, fire);
    fire.hotspots++;
    const point = known.get(id);
    if (point && !(fire.last && Date.parse(point.observed_at) <= Date.parse(fire.last))) {
      fire.last = point.observed_at;
      fire.district = point.district ?? fire.district;
    }
  });
  return [...fires.values()].sort((a, b) => (Date.parse(b.last ?? "") || 0) - (Date.parse(a.last ?? "") || 0) || b.hotspots - a.hotspots);
}

/** One mark can stand for several fires that lie close together. Without more than one, there is nothing to list. */
export async function firesBehind(item: FireGroup, eventOf: (id: string) => Promise<string | undefined>,
  points: () => Promise<HotspotFeature[]>) {
  const events = await Promise.all(item.members.map(eventOf));
  if (new Set(events.filter(Boolean)).size < 2) return [];
  return sortBehind(item.members, events, await points());
}
