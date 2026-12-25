import type { PassRow } from "./passes";

/** One satellite needs about 100 minutes to come round again. The map data uses the same limit. */
export const samePass = 10 * 60_000;

/** A satellite sends one pass as short pieces. A fire on the join is in two of them, a minute or so apart. */
export function onePerPass(rows: PassRow[]) {
  const kept: PassRow[] = [];
  for (const row of rows) {
    const same = kept.find(other => other.satellite === row.satellite && Date.parse(other.date) - Date.parse(row.date) <= samePass);
    if (!same) { kept.push(row); continue; }
    const main = same.outline && !row.outline ? same : row;
    const both = same.outline && row.outline;
    Object.assign(same, main, {
      max: Math.max(same.max ?? 0, row.max ?? 0) || null,
      count: same.count == null ? row.count : same.count + (row.count ?? 0),
    }, both && {
      // The two readings give no single median.
      median: null,
      outline: { type: "MultiPolygon", coordinates: [same.outline, row.outline]
        .flatMap(outline => outline!.type === "Polygon" ? [outline!.coordinates] : outline!.coordinates) },
    });
  }
  return kept;
}
