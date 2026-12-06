import { statusPill } from "../../components/ui/icons";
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
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / 60_000));
    const age = minutes < 1 ? "just now" : new Intl.RelativeTimeFormat("en-IN", { style: "short" })
      .format(minutes < 60 ? -minutes : -Math.floor(minutes / (minutes < 1440 ? 60 : 1440)),
        minutes < 60 ? "minute" : minutes < 1440 ? "hour" : "day");
    target.append(statusPill("Updated " + age, "neutral", "clock"));
  }
  target.hidden = false;
}
