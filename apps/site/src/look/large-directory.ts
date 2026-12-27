import { listFires } from "../lib/dossier/data";
import { biggestFire } from "../lib/fire-map/months";
import type { Place } from "../lib/portal/areas";
import { liveFires, matches, type ListedFire } from "./fire-list";

const dayMs = 86_400_000;

/** The directory counts fires even when they share one map mark or have no dot yet. */
export async function largeDirectory(states: readonly Place[], reload = false) {
  const { items, asOf, updatedAt } = await listFires(reload);
  const date = asOf ?? updatedAt ?? "";
  const cutoff = Date.parse(date);
  if (!Number.isFinite(cutoff)) throw new Error("The fire list has no time");
  return { cutoff, date, fires: liveFires(items.filter(item => item.tier === "large"), states).sort(biggestFire) };
}

export function inLastDays({ cutoff, fires }: Awaited<ReturnType<typeof largeDirectory>>, days: number) {
  return fires.filter(item => Date.parse(item.last) >= cutoff - days * dayMs);
}

export function inFirePlace(fire: ListedFire, place?: Place) {
  return place?.state_lgd_code
    ? fire.state === place.state_lgd_code && matches(fire, { district: place, find: "" })
    : !place || fire.state === place.lgd_code;
}
