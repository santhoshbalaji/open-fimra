import { sparkPoints } from "../../components/ui/spark";
import { formatCount } from "../numbers";
import { tableFallback } from "./dom";

export function fillKpi(tile: Element, value: number | string, scope?: string, trend?: {
  bins: readonly [string, number][];
  caption: string;
}) {
  tile.querySelector("[data-kpi-value]")!.textContent = typeof value === "number" ? formatCount(value) : value;
  const note = tile.querySelector<HTMLElement>("[data-kpi-scope]")!;
  if (scope) {
    note.textContent = scope;
    note.hidden = false;
  }
  if (trend?.bins.length) {
    const chart = tile.querySelector<SVGSVGElement>("[data-kpi-trend]")!;
    chart.querySelector("polyline")!.setAttribute("points", sparkPoints(trend.bins.map(([, n]) => n)).map(point => point.join(",")).join(" "));
    chart.removeAttribute("data-empty");
    const caption = tile.querySelector<HTMLElement>("[data-kpi-caption]")!;
    caption.textContent = trend.caption;
    caption.hidden = false;
    tile.querySelector("[data-kpi-table]")!.replaceChildren(tableFallback(
      tile.querySelector("[data-kpi-label]")!.textContent + " trend",
      ["Period", "Hotspots"], trend.bins.map(([label, count]) => [label, formatCount(count)])));
  }
}

export function fillRankedList(section: Element, ranked: readonly { label: string; href: string; count: number }[]) {
  const list = section.querySelector("[data-ranked-items]")!;
  const template = section.querySelector<HTMLTemplateElement>("[data-ranked-row]")!;
  const maximum = Math.max(1, ...ranked.map(row => row.count));
  list.replaceChildren(...ranked.map(({ label, href, count }) => {
    const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    const name = row.querySelector<HTMLAnchorElement>("[data-rank-name]")!;
    name.textContent = label;
    name.href = href;
    row.style.setProperty("--rank-fill", `${100 * count / maximum}%`);
    row.querySelector("[data-rank-count]")!.textContent = formatCount(count);
    return row;
  }));
  const empty = section.querySelector<HTMLElement>("[data-rank-empty]");
  if (empty) empty.hidden = ranked.length > 0;
}
