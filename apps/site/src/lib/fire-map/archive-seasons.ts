import { seasonLabel } from "../portal/charts.ts";
import type { MonthRow, MonthSummary } from "./months.ts";

export function pastSeasons(rows: readonly Pick<MonthRow, "month" | "until">[], currentYear: number) {
  const finished = new Set(rows.filter(row => !row.until).map(row => row.month));
  return Array.from({ length: Math.max(0, currentYear - 2023) }, (_, i) => {
    const year = currentYear - 1 - i;
    const end = year + 1;
    const part = year === 2023;
    const expected = ["11", "12", "01", "02", "03", "04", "05", "06"].slice(part ? 3 : 0)
      .map(month => `${month >= "11" ? year : end}-${month}`);
    const months = expected.filter(month => finished.has(month));
    return {
      key: `${year}-${String(end).slice(-2)}`,
      label: seasonLabel(year) + (part ? ", from Feb 2024" : ""),
      span: part ? "Feb–Jun 2024 (part season)" : `Nov ${year}–Jun ${end}`,
      months,
      missing: expected.length - months.length,
    };
  }).filter(season => season.months.length);
}

export type ArchiveSeason = ReturnType<typeof pastSeasons>[number];

/** Add the published month totals. A month absent from the archive is never added as zero. */
export async function seasonCounts(season: ArchiveSeason, month: (key: string) => Promise<MonthSummary>) {
  const files = await Promise.all(season.months.map(key => month(key)));
  const states = new Map<string, number>();
  let hotspots = 0, unknown = 0;
  for (const file of files) {
    hotspots += file.hotspots;
    unknown += file.no_state[0];
    for (const [code, count] of file.states) states.set(code, (states.get(code) ?? 0) + count);
  }
  return { hotspots, states, unknown };
}
