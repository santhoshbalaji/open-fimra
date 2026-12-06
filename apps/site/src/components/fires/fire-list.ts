import "./fire-list.css";
import { statusPill } from "../ui/icons";
import type { FireRow } from "../../lib/dossier/data";
import { dossierCopy as copy } from "../../lib/dossier/copy";
import { formatCount } from "../../lib/numbers";
import { pageHref } from "../../lib/pages";
import { element, link, table, writeTableRows } from "../../lib/portal/dom";
import { timeLabel } from "../../lib/timestamps";

export const firePageHref = (id: string) => pageHref("dossier") + "?" + new URLSearchParams({ id });

export function fireList(container: HTMLElement) {
  const numeric = [4];
  const scroller = table("Published fire pages", ["Fire page", "Tier", "First seen (IST)", "Last seen (IST)", "VIIRS hotspots"], [], numeric);
  const data = scroller.querySelector("table")!;
  data.dataset.stacked = "";
  data.setAttribute("role", "table");
  data.tHead!.setAttribute("role", "rowgroup");
  data.tHead!.rows[0].setAttribute("role", "row");
  Array.from(data.tHead!.rows[0].cells).forEach(cell => cell.setAttribute("role", "columnheader"));
  data.tBodies[0].setAttribute("role", "rowgroup");
  container.append(scroller);

  return (fires: readonly FireRow[]) => writeTableRows(data, fires.map(fire => {
    const title = link(copy.title(fire.district_name), firePageHref(fire.id));
    title.className = "fire-list-link";
    const state = element("span", fire.state_name ?? "State unavailable");
    title.append(state);
    const when = (date: string) => Object.assign(element("time", timeLabel(date)), { dateTime: date });
    return [title, statusPill(copy.tier[fire.tier]), when(fire.first_seen), when(fire.last_seen), formatCount(fire.viirs_count)];
  }), numeric);
}
