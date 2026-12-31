import type { Areas, NationalSeason } from "./areas";
import { istDate, plusDays } from "../timestamps.ts";

export { istDate, plusDays };

const calendarDate = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const dateLabel = (value: string) => calendarDate.format(new Date(value + "T00:00:00Z"));
export const seasonLabel = (year: number) => `${year}–${String(year + 1).slice(-2)}`;
export const months = ["Nov", "Dec", "Jan", "Feb", "Mar", "Apr", "May", "Jun"];
export const unavailable = "—";

export function dailySeries(summary: { daily: [string, number[]][] }, areas: Areas) {
  const column = areas.column("map_detections");
  const values = new Map(summary.daily.map(([day, columns]) => {
    const count = columns[column];
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid daily hotspot count");
    return [day, count];
  }));
  const rows: [string, number][] = [];
  for (let day = areas.index.season_series_start; day < areas.index.season_series_end_exclusive; day = plusDays(day, 1)) {
    rows.push([day, values.get(day) ?? 0]);
  }
  return rows;
}

export const orderedSeasons = (seasons: NationalSeason[]) => seasons.sort((a, b) => b.start_year - a.start_year);
