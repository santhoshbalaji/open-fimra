import type { FireRow } from "../lib/dossier/data";
import type { MonthFire } from "../lib/fire-map/months";
import type { Place } from "../lib/portal/areas";
import { istDate, plusDays } from "../lib/timestamps.ts";
import { words } from "../lib/portal/names.ts";

/** One fire in a list. The files of a month name a place by its code, and the live list by its name. */
export interface ListedFire extends Omit<MonthFire, "at"> {
  at?: MonthFire["at"];
  large: boolean;
  stateName?: string;
  districtName?: string;
}

const plain = (name?: string | null) => words(name ?? "").join(" ");

export function liveFires(rows: readonly FireRow[], states: readonly Place[]): ListedFire[] {
  const codes = new Map(states.map(({ name, lgd_code }) => [plain(name), lgd_code]));
  return rows.map(row => ({
    id: row.id, first: row.first_seen, last: row.last_seen, hotspots: row.viirs_count, large: row.tier === "large", at: row.location,
    state: codes.get(plain(row.state_name)), stateName: row.state_name ?? undefined, districtName: row.district_name ?? undefined,
  }));
}

export interface Filters { state?: Place; district?: Place; find: string }
const inDistrict = (fire: ListedFire, { lgd_code, name }: Place) => fire.district ? fire.district === lgd_code : plain(fire.districtName) === plain(name);
export const matches = (fire: ListedFire, { state, district, find }: Filters) =>
  (!state || fire.state === state.lgd_code) && (!district || inDistrict(fire, district)) && fire.id.includes(find);

/** Count the fires of each place in the list. */
export function countPlaces(fires: readonly ListedFire[], places: readonly Place[], within?: Place) {
  const counts = places.map(place => ({ place, count: fires.filter(fire => within ? inDistrict(fire, place) : fire.state === place.lgd_code).length }));
  return counts.sort((a, b) => b.count - a.count || a.place.name.localeCompare(b.place.name));
}

/** Count the fires of each day in India from the first day to the last. */
export function countDays(dates: readonly string[], first: string, last: string) {
  const counts = new Map<string, number>();
  for (const date of dates) {
    const day = istDate(Date.parse(date));
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const days: [string, number][] = [];
  for (let day = first; day <= last; day = plusDays(day, 1)) days.push([day, counts.get(day) ?? 0]);
  return days;
}
