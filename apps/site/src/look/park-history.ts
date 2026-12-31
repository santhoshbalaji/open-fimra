import { isMonth, monthName } from "../lib/fire-map/months";
import { archiveSeasonYear, seasonMonths } from "../lib/fire-map/archive-seasons";
import { parkArchive, parkCounts, parkSeasonWords, type ParkIndex, type ParkNumbers } from "../lib/fire-map/parks";
import { element, table } from "../lib/portal/dom";
import { parkNumber } from "./park-words";
import { linkTable } from "./rows";

export const historyTitle = "Seen here before";
export const parkColumns = ["Season", "Inside park", "Up to 10 km around"];

export function parkHistoryRows(index: ParkIndex, data: ParkNumbers | undefined, href: (window: string) => string) {
  return ["season", ...parkArchive(index).seasons.map(({ key }) => key)].map(key => ({
    label: parkSeasonWords(index, archiveSeasonYear(key) ?? index.current_season),
    href: href(key), cells: parkCounts(index, data, key).slice(0, 2),
  }));
}

export function showHistory(host: HTMLElement, headings: string[], rows: ReturnType<typeof parkHistoryRows>) {
  host.replaceChildren(linkTable(historyTitle, headings, rows, [1, 2]));
}

export function parkChart(host: HTMLElement, index: ParkIndex, data: ParkNumbers, window: string, inside: string) {
  const year = archiveSeasonYear(window) ?? (isMonth(window)
    ? Number(window.slice(0, 4)) - Number(window.slice(5) < "11") : index.current_season);
  const keys = seasonMonths(year);
  const body = host.querySelector<HTMLElement>("[data-park-bars]")!;
  const title = host.querySelector<HTMLElement>("[data-park-chart-title]")!;
  const details = host.querySelector<HTMLElement>("[data-park-month-counts]");
  const fields = keys.map(key => parkCounts(index, data, key));
  const switcher = host.querySelector<HTMLElement>("[data-park-metric]");
  const draw = (metric: number) => {
    const heading = metric ? "Up to 10 km around" : inside;
    title.textContent = `${heading} by month · ${parkSeasonWords(index, year)}`;
    const maximum = Math.max(1, ...fields.map(values => values[metric] ?? 0));
    body.setAttribute("aria-hidden", String(Boolean(details)));
    body.replaceChildren(...keys.map((key, i) => {
      const count = fields[i][metric];
      const name = monthName(key);
      const cell = element("div"), line = element("span");
      const bar = element("i");
      bar.style.blockSize = `${100 * (count ?? 0) / maximum}%`;
      line.append(count === null ? element("small", "–") : bar);
      cell.append(line, element("em", name.slice(0, 3)));
      cell.title = `${name}: ${parkNumber(count)}`;
      if (!details) {
        line.setAttribute("aria-hidden", "true");
        cell.lastElementChild!.setAttribute("aria-hidden", "true");
        cell.append(element("span", `${name}: ${parkNumber(count)}`, "sr-only"));
      }
      return cell;
    }));
    details?.replaceChildren(table("Hotspots by month", ["Month", heading],
      keys.map((key, i) => [monthName(key), parkNumber(fields[i][metric])]), [1], { visuallyHideCaption: true }));
  };
  let choose = (metric: number) => draw(metric);
  if (switcher) {
    const buttons = switcher.querySelectorAll("button");
    for (const button of buttons) button.onclick = () => choose(Number(button.value));
    choose = metric => {
      for (const button of buttons) button.setAttribute("aria-pressed", String(Number(button.value) === metric));
      draw(metric);
    };
    const pressed = switcher.querySelector<HTMLButtonElement>("[aria-pressed=true]");
    choose(Number(pressed?.value ?? 0));
  } else draw(0);
  host.hidden = false;
}
