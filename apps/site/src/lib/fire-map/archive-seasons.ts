import { seasonLabel } from "../portal/charts.ts";
import type { MonthRow, MonthSummary } from "./months.ts";

const seasonKey = (year: number) => `${year}-${String(year + 1).slice(-2)}`;

export function archiveSeasonYear(key?: string) {
  const year = Number(key?.slice(0, 4));
  return year >= 2023 && year <= 2099 && key === seasonKey(year) ? year : undefined;
}

export function seasonMonths(year: number) {
  return ["11", "12", "01", "02", "03", "04", "05", "06"].map(month => `${month >= "11" ? year : year + 1}-${month}`);
}

export function pastSeasons(rows: readonly Pick<MonthRow, "month" | "until">[], currentYear: number) {
  const finished = new Set(rows.filter(row => !row.until).map(row => row.month));
  return Array.from({ length: Math.max(0, currentYear - 2023) }, (_, i) => {
    const year = currentYear - 1 - i;
    const end = year + 1;
    const part = year === 2023;
    const expected = seasonMonths(year).slice(part ? 3 : 0);
    const months = expected.filter(month => finished.has(month));
    return {
      key: seasonKey(year),
      label: seasonLabel(year) + (part ? ", from Feb 2024" : ""),
      span: part ? "Feb–Jun 2024 (part season)" : `Nov ${year}–Jun ${end}`,
      months,
      missing: expected.length - months.length,
    };
  }).filter(season => season.months.length);
}

export type ArchiveSeason = ReturnType<typeof pastSeasons>[number];

export function seasonCoverageNote({ missing }: ArchiveSeason) {
  return missing ? `Counts use the available months. ${missing === 1 ? "One month is" : `${missing} months are`} missing.` : "";
}

/** Add the published month totals. A month absent from the archive is never added as zero. */
export async function seasonCounts(season: ArchiveSeason, month: (key: string) => Promise<MonthSummary>) {
  const files = await Promise.all(season.months.map(key => month(key)));
  const states = new Map<string, number>();
  const seen = new Map<string, number>();
  const checked = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid or missing hotspot count");
    return count;
  };
  let hotspots = 0, known = 0, unknown = 0;
  for (const file of files) {
    hotspots += checked(file.hotspots);
    unknown += checked(file.no_state[0]);
    for (const [code, count] of file.states) {
      known += checked(count);
      states.set(code, (states.get(code) ?? 0) + count);
      seen.set(code, (seen.get(code) ?? 0) + 1);
    }
  }
  for (const [code, appearances] of seen) if (appearances !== files.length) states.delete(code);
  /** The month with the most hotspots, in one state or in India. The latest one stands for an empty season. */
  const busiest = (code?: string) => files.reduce((most, file, i) => {
    const count = code ? file.states.find(([state]) => state === code)?.[1] ?? 0 : file.hotspots;
    return count > most.count ? { count, month: season.months[i] } : most;
  }, { count: 0, month: season.months.at(-1)! }).month;
  return { hotspots, known, states, unknown, busiest };
}
