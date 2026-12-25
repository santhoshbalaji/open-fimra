import type { FireGroup } from "../lib/fire-map/publication";
import type { TrackedFire } from "../components/fires/tracked-fires";
import { passStarts } from "./passes-time.ts";
import type { Time } from "./times";

/** One possible fire that satellites saw in two passes or more. */
export interface SeenAgain {
  id: string;
  state?: string;
  district?: string;
  districtName?: string;
  last: number;
  hotspots: number;
  large: boolean;
}

/** Marks with one pass each can show the same pass. */
function passesOf(marks: readonly FireGroup[]) {
  const looks = marks.map(group => ({ satellite: group.satellites?.join() ?? "", date: group.first }));
  return new Set(passStarts(looks).map((start, i) => `${looks[i].satellite} ${start}`)).size;
}

/**
 * The fires seen more than once, from the marks of the last seven days. The short list of
 * fire records adds those that the marks do not show as seen twice. The newest is first.
 */
export function seenAgain(groups: readonly FireGroup[], listed: readonly TrackedFire[] = []): SeenAgain[] {
  const records = new Map<string, FireGroup[]>();
  for (const group of groups) {
    if (!group.event || group.steady) continue;
    const marks = records.get(group.event);
    if (marks) marks.push(group);
    else records.set(group.event, [group]);
  }
  const known = new Map(listed.map(fire => [fire.id, fire]));
  const fires: SeenAgain[] = [];
  for (const [id, marks] of records) {
    const fire = known.get(id);
    if (!fire && !marks.some(group => group.passes > 1) && passesOf(marks) < 2) continue;
    const newest = marks.reduce((a, b) => Date.parse(b.last) > Date.parse(a.last) ? b : a);
    fires.push({
      id, state: newest.state_lgd_code, district: newest.district_lgd_code, districtName: newest.district,
      last: Date.parse(newest.last), hotspots: marks.reduce((sum, group) => sum + group.hotspots, 0),
      large: fire ? fire.tier === "large" : marks.some(group => group.large),
    });
  }
  for (const fire of listed) {
    if (records.has(fire.id)) continue;
    fires.push({
      id: fire.id, state: fire.state_lgd_code ? String(fire.state_lgd_code) : undefined,
      district: fire.district_lgd_code ? String(fire.district_lgd_code) : undefined, districtName: fire.district_name,
      last: Date.parse(fire.last_seen), hotspots: fire.viirs_count ?? 0, large: fire.tier === "large",
    });
  }
  return fires.sort((a, b) => b.last - a.last || a.id.localeCompare(b.id));
}

/** The marks reach back seven days, so a season also shows the last seven days. */
export const markTime = (time: Time) => time.key === "24h"
  ? { days: 1, words: "last 24 hours" } : { days: 7, words: "last 7 days" };

export const seenSince = (fires: readonly SeenAgain[], cutoff: number, time: Time) =>
  fires.filter(fire => fire.last >= cutoff - markTime(time).days * 86_400_000);
