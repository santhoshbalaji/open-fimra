import type { Snapshot } from "../lib/fire-map/publication";

export const rateLabel = "For each 1,000 sq km of tree cover";
const smallRate = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const largeRate = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

export function stateComparisonAvailable(snapshot: Snapshot) {
  return "parks" in snapshot && Boolean(snapshot.parks) && "seen_before" in snapshot && Boolean(snapshot.seen_before);
}

export function hotspotRate(count: number | null, area: number | undefined) {
  return count !== null && area !== undefined && area >= 1000 ? count * 1000 / area : null;
}

export function formatRate(rate: number) {
  return rate ? (rate < 10 ? smallRate : largeRate).format(rate) : "0";
}
