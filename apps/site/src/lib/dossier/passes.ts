import { formatCount } from "../numbers";
import { dossierCopy as c } from "./copy";
import type { Detail, EventSummary, Outline } from "./data";
import { onePerPass } from "./one-pass";

export interface PassRow {
  date: string;
  satellite: string;
  product?: string;
  count: number | null;
  median: number | null;
  max: number | null;
  outline?: Outline;
}

/** One row for each time a satellite measured this fire, newest first. */
export function passRows(event: EventSummary): PassRow[] {
  const detail = event.dossier;
  const passKey = (date: string, satellite: string | null) => `${Date.parse(date)}:${satellite ?? ""}`;
  const hotspots = new Map((detail?.passes?.rows ?? []).map(row => [passKey(row.observed_at, row.satellite), row]));
  const rows = (detail?.frp?.rows ?? []).filter(row => ["SLSTR", "MODIS", "VIIRS"].includes(row.instrument)).map((row): PassRow => {
    const key = passKey(row.observed_at, row.satellite);
    const pass = row.instrument === "VIIRS" ? hotspots.get(key) : undefined;
    if (pass) hotspots.delete(key);
    const count = pass?.viirs_count ?? (row.instrument === "VIIRS" && event.pass_count_by_sensor.VIIRS === 1 &&
      Date.parse(row.observed_at) === Date.parse(event.first_seen) ? event.viirs_count : null);
    return { date: row.observed_at, satellite: `${row.satellite} ${row.instrument}`, product: row.product,
      count, median: row.median_mw, max: row.max_mw, outline: pass?.outline };
  });
  for (const pass of hotspots.values()) rows.push({
    date: pass.observed_at, satellite: pass.satellite ? `${pass.satellite} VIIRS` : "VIIRS",
    count: pass.viirs_count, median: null, max: null, outline: pass.outline,
  });
  return onePerPass(rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)));
}

/** Later passes that did not see this fire. */
export function missedPasses(coverage: Detail["coverage"]) {
  const sky = coverage?.sky_counts;
  const missed: [number, (n: string, single: boolean) => string][] = [
    [coverage?.beside_passes?.length ?? 0, c.beside],
    [sky?.clear ?? 0, c.notSeenClear], [sky?.cloudy ?? 0, c.notSeenCloudy],
    [sky?.unknown ?? coverage?.delivered_no_detection ?? 0, c.notSeen],
    [coverage?.missed_or_not_delivered ?? 0, c.noData],
  ];
  return missed.flatMap(([count, text]) => count ? [text(formatCount(count), count === 1)] : []);
}
