import type { PassRow } from "./passes";

/** A satellite sends one pass as short pieces. A fire on the join is in two of them, a minute or so apart. */
export function onePerPass(rows: PassRow[]) {
  const kept: PassRow[] = [];
  for (const row of rows) {
    const same = kept.find(other => other.satellite === row.satellite && Date.parse(other.date) - Date.parse(row.date) < 600_000);
    if (!same || (same.outline && row.outline)) { kept.push(row); continue; }
    const main = same.outline ? same : row;
    Object.assign(same, main, { max: Math.max(same.max ?? 0, row.max ?? 0) || null });
  }
  return kept;
}
