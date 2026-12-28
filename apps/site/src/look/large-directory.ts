import { listFires } from "../lib/dossier/data";
import { biggestFire } from "../lib/fire-map/months";
import type { Place } from "../lib/portal/areas";
import { liveFires } from "./fire-list";

export async function fireDirectory(states: readonly Place[], reload = false) {
  const { items, asOf, updatedAt } = await listFires(reload);
  const date = asOf ?? updatedAt ?? "";
  const cutoff = Date.parse(date);
  if (!Number.isFinite(cutoff)) throw new Error("The fire list has no time");
  return { cutoff, date, fires: liveFires(items, states) };
}

/** The directory counts fires even when they share one map mark or have no dot yet. */
export async function largeDirectory(states: readonly Place[], reload = false) {
  const { cutoff, date, fires } = await fireDirectory(states, reload);
  return { cutoff, date, fires: fires.filter(fire => fire.large).sort(biggestFire) };
}
