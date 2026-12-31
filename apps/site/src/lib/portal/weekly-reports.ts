import { istDate, plusDays } from "../timestamps.ts";

type Day = [date: string, count: number];
type PlaceSeries = { path: string; name: string; days: readonly Day[] };

type PlaceTotal = { path: string; name: string; count: number };
export interface WeeklyReport {
  week: string;
  start: string;
  end: string;
  published: string;
  asOf: string;
  days: Day[];
  total: number;
  previous: { count: number; days: number } | undefined;
  states: PlaceTotal[];
  unassigned: number;
  districts: PlaceTotal[];
}

const dayOfWeek = (date: string) => new Date(date).getUTCDay();

function isoWeek(monday: string) {
  const year = plusDays(monday, 3).slice(0, 4); // Thursday is always in the week’s ISO year.
  const jan4 = year + "-01-04";
  const firstMonday = plusDays(jan4, -((dayOfWeek(jan4) + 6) % 7));
  const week = (Date.parse(monday) - Date.parse(firstMonday)) / 604_800_000 + 1;
  return `${year}-w${String(week).padStart(2, "0")}`;
}

function sumDays(days: readonly Day[]) {
  return days.reduce((total, [, count]) => total + count, 0);
}

export function weeklyReports(asOf: string, india: readonly Day[], states: PlaceSeries[], districts: PlaceSeries[]): WeeklyReport[] {
  if (!india.length) return [];
  // The shared daily series is dense and starts on the same date for every place.
  const offset = (8 - dayOfWeek(india[0][0])) % 7;
  const today = istDate(Date.parse(asOf));
  const reports: WeeklyReport[] = [];
  function rank(places: PlaceSeries[], start: number) {
    return places.map(({ path, name, days }) => ({ path, name, count: sumDays(days.slice(start, start + 7)) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "en-IN") || a.path.localeCompare(b.path));
  }
  for (let i = offset; i + 7 <= india.length && india[i + 6][0] < today; i += 7) {
    const days = india.slice(i, i + 7);
    const start = days[0][0], end = days[6][0];
    const total = sumDays(days);
    const stateTotals = rank(states, i);
    const unassigned = total - stateTotals.reduce((sum, state) => sum + state.count, 0);
    if (unassigned < 0) throw new Error(`State hotspot totals exceed India’s total for the week of ${start}`);
    const before = india.slice(Math.max(0, i - 7), i);
    reports.push({
      week: isoWeek(start), start, end, published: plusDays(end, 1), asOf, days, total,
      previous: before.length ? { count: sumDays(before), days: before.length } : undefined,
      states: stateTotals, unassigned, districts: rank(districts, i).filter(place => place.count > 0).slice(0, 10),
    });
  }
  return reports.reverse();
}

const month = new Intl.DateTimeFormat("en-IN", { month: "long", timeZone: "UTC" });
function fullDay(date: string) {
  return `${Number(date.slice(8))} ${month.format(new Date(date))}`;
}

export function weekLabel({ start, end }: Pick<WeeklyReport, "start" | "end">) {
  const from = start.slice(0, 7) === end.slice(0, 7) ? Number(start.slice(8)) : fullDay(start);
  const year = start.slice(0, 4) === end.slice(0, 4) ? "" : " " + start.slice(0, 4);
  return `${from}${year} to ${fullDay(end)} ${end.slice(0, 4)}`;
}
