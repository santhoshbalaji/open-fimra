import { monthName } from "../lib/fire-map/months";
import { formatCount } from "../lib/numbers";
import { element, table } from "../lib/portal/dom";

export const historyTitle = "Seen here before";
const number = (count: number | null) => count === null ? "–" : formatCount(count);

export function historyMonths(body: HTMLElement, details: HTMLElement | null, heading: string,
  keys: readonly string[], counts: readonly (number | null)[]) {
  const maximum = Math.max(1, ...counts.map(count => count ?? 0));
  body.setAttribute("aria-hidden", String(Boolean(details)));
  body.replaceChildren(...keys.map((key, i) => {
    const count = counts[i], name = monthName(key);
    const cell = element("div"), line = element("span"), bar = element("i");
    bar.style.blockSize = `${100 * (count ?? 0) / maximum}%`;
    line.append(count === null ? element("small", "–") : bar);
    cell.append(line, element("em", name.slice(0, 3)));
    cell.title = `${name}: ${number(count)}`;
    if (!details) {
      line.setAttribute("aria-hidden", "true");
      cell.lastElementChild!.setAttribute("aria-hidden", "true");
      cell.append(element("span", `${name}: ${number(count)}`, "sr-only"));
    }
    return cell;
  }));
  details?.replaceChildren(table("Hotspots by month", ["Month", heading],
    keys.map((key, i) => [monthName(key), number(counts[i])]), [1], { visuallyHideCaption: true }));
}
