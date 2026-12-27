import type { FireGroup, HotspotFeature } from "../../lib/fire-map/publication";
import type { PlaybackPoint } from "./canvas";
import { passStarts } from "../passes-time.ts";

/** What the satellites saw of a group in one period. A group itself covers the last seven days. */
export type Seen = Pick<FireGroup, "passes" | "satellites" | "frp_mw_max">;
export const notSeen: Seen = { passes: 0 };

// The point files use short codes where the groups have full names.
const satelliteNames: Record<string, string> = {
  "1": "NOAA-20", "2": "NOAA-21", N20: "NOAA-20", N21: "NOAA-21", N: "Suomi NPP", SNPP: "Suomi NPP",
  A: "Aqua", T: "Terra", S3A: "Sentinel-3A", S3B: "Sentinel-3B",
};
export const satelliteName = (code: string) => satelliteNames[code.trim().toUpperCase()] ?? code.trim();

/** Work out what was seen of each group in these points, with the rules of the publisher: hotspots of one
 * satellite within ten minutes are one pass (pass_starts in fire_link_geometry.py), and heat has one decimal. */
export function seenIn(points: readonly HotspotFeature[], groupOf: ReadonlyMap<string, Pick<FireGroup, "id">>) {
  const seen = new Map<string, Seen>();
  for (const [id, found] of Map.groupBy(points, point => groupOf.get(point.properties.hotspot_id)?.id)) {
    if (id === undefined) continue;
    const facts = found.map(({ properties }) => properties);
    const satellites = facts.map(point => satelliteName(point.satellite || "Unknown"));
    const starts = passStarts(facts.map((point, i) => ({ satellite: satellites[i], date: point.observed_at })));
    const heat = facts.flatMap(point => point.frp_mw ?? []);
    seen.set(id, {
      passes: new Set(starts.map((start, i) => `${satellites[i]} ${start}`)).size,
      satellites: [...new Set(satellites)].sort(),
      ...(heat.length && { frp_mw_max: Math.round(Math.max(...heat) * 10) / 10 }),
    });
  }
  return seen;
}

const dayMs = 86_400_000;
const indiaDay = (time: number) => new Date(time + 19_800_000).toISOString().slice(0, 10);
export interface WeekDay { day: string; points: PlaybackPoint[]; from?: string }
/** Share the last seven days out over the dates in India. The first date starts at the hour of the cutoff. */
export function weekDays(points: readonly PlaybackPoint[], cutoff: number): WeekDay[] {
  // A cutoff at midnight ends the day before it.
  const start = cutoff - 7 * dayMs, last = cutoff - 1;
  const byDay = Map.groupBy(points, point => indiaDay(Math.min(last, Math.max(start, Date.parse(point.properties.observed_at)))));
  const days: WeekDay[] = [];
  for (let time = Date.parse(indiaDay(start)); time <= Date.parse(indiaDay(last)); time += dayMs) {
    const day = new Date(time).toISOString().slice(0, 10);
    days.push({ day, points: byDay.get(day) ?? [] });
  }
  const clock = new Date(start + 19_800_000).toISOString().slice(11, 16);
  if (clock !== "00:00") days[0].from = clock;
  return days;
}
