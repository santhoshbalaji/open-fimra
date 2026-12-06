import "./fire-list.css";
import { statusPill } from "../ui/icons";
import type { FireRow } from "../../lib/dossier/data";
import { dossierCopy as copy } from "../../lib/dossier/copy";
import { formatCount } from "../../lib/numbers";
import { firePageHref } from "../../lib/pages";
import { element, fillTableRows, link, table } from "../../lib/portal/dom";
import { timeLabel } from "../../lib/timestamps";

export function fireList(container: HTMLElement) {
  const numeric = [4];
  const options = { stacked: "cards", rowLinks: true } as const;
  const scroller = table("Published fire pages", ["Fire page", "Tier", "First seen (IST)", "Last seen (IST)", "VIIRS hotspots"], [], numeric, options);
  const body = scroller.querySelector("tbody")!;
  container.append(scroller);

  return (fires: readonly FireRow[]) => fillTableRows(body, fires.map(fire => {
    const title = link(copy.title(fire.district_name), firePageHref(fire.id));
    title.className = "fire-list-link";
    const state = element("span", fire.state_name ?? "State unavailable");
    title.append(state);
    const when = (date: string) => Object.assign(element("time", timeLabel(date)), { dateTime: date });
    return [title, statusPill(copy.tier[fire.tier]), when(fire.first_seen), when(fire.last_seen), formatCount(fire.viirs_count)];
  }), numeric, options);
}
