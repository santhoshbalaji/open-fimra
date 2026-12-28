import type { MultiPolygon, Position } from "geojson";
import type { FireGroup, HotspotFeature, PublishedVersion } from "../lib/fire-map/publication";
import { samePass } from "../lib/dossier/one-pass.ts";
import { sortBehind, type Behind } from "./map/behind.ts";

type Reader = Pick<PublishedVersion, "fireGroups" | "hotspotEvent" | "weekPoints">;
export interface Nearby { fires: Behind[]; spots: { at: Position; date: string }[]; outlines: { outline: MultiPolygon; date: string }[] }

/** A mark this far away, in degrees, cannot hold a hotspot of the fire. */
const reach = .5;

/**
 * The other public fires on the marks of the last seven days that hold this fire.
 * Their hotspots stay theirs. A fire without a public page is not listed.
 */
export async function nearbyFires(version: Reader, id: string, [lng, lat]: readonly [number, number]): Promise<Nearby> {
  const close = (await version.fireGroups("groups"))
    .filter(group => group.event === id || Math.abs(group.lon - lng) < reach && Math.abs(group.lat - lat) < reach);
  const marks: { group: FireGroup; events: (string | undefined)[] }[] = [];
  for (const group of close) {
    const events = await Promise.all(group.members.map(version.hotspotEvent));
    if (events.includes(id)) marks.push({ group, events });
  }
  const members = marks.flatMap(({ group }) => group.members), events = marks.flatMap(mark => mark.events);
  const outlines = close.filter(group => group.event && group.event !== id && group.outline && !group.steady
    && !marks.some(mark => mark.group === group)).map(group => ({
    outline: { type: "MultiPolygon" as const, coordinates: group.outline! }, date: group.last,
  }));
  if (!events.some(event => event && event !== id)) return { fires: [], spots: [], outlines };

  const places = marks.flatMap(({ group }) => group.outline?.flat(2) ?? [[group.lon, group.lat]]);
  const [across, up] = [0, 1].map(axis => places.map(place => place[axis]));
  const points: HotspotFeature[] = await version.weekPoints([Math.floor(Math.min(...across)), Math.floor(Math.min(...up)),
    Math.ceil(Math.max(...across)), Math.ceil(Math.max(...up))].join(","));
  const owner = new Map(members.map((member, i) => [member, events[i]]));
  return {
    outlines,
    fires: sortBehind(members, events, points).filter(fire => fire.event !== id),
    spots: points.filter(({ properties }) => (owner.get(properties.hotspot_id) ?? id) !== id)
      .map(({ geometry, properties }) => ({ at: geometry.coordinates, date: properties.observed_at })),
  };
}

/** The hotspots of one satellite pass. The record gives the middle of the pass, and each hotspot its own second. */
export const spotsAt = ({ spots }: Nearby, pass: string) =>
  spots.filter(spot => Math.abs(Date.parse(spot.date) - Date.parse(pass)) <= samePass).map(spot => spot.at);
