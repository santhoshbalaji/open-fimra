import { statusPill } from "../../components/ui/icons";
import { elapsed } from "../portal/panels";
import { element } from "../portal/dom";
import { snapshotLabel } from "../timestamps";

type LoadState = "loading" | "delayed" | "empty" | "error" | null;

export function fireLoadState(root: HTMLElement, state: LoadState) {
  for (const notice of root.querySelectorAll<HTMLElement>(":scope > [data-async]")) {
    notice.hidden = notice.dataset.async !== state;
  }
  const timer = state === "loading" ? window.setTimeout(() => fireLoadState(root, "delayed"), 4_000) : undefined;
  return () => window.clearTimeout(timer);
}

export function when(date: string) {
  return Object.assign(element("time", snapshotLabel(date)), { dateTime: date });
}

export function showPublicationTime(target: HTMLElement, asOf?: string, updatedAt = asOf, label = "Data as of") {
  if (!asOf || !Number.isFinite(Date.parse(asOf))) return;
  const timestamp = element("span", label + " ");
  timestamp.append(when(asOf));
  target.replaceChildren(timestamp);
  if (updatedAt && Number.isFinite(Date.parse(updatedAt))) {
    const tone = Date.now() - Date.parse(updatedAt) > 2 * 3_600_000 ? "warn" : "ok";
    target.prepend(statusPill("Updated " + elapsed(updatedAt), tone, "clock"));
  }
  target.hidden = false;
}
