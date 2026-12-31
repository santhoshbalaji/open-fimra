import { formatCount } from "../lib/numbers";
import { unavailable } from "../lib/portal/charts";
import { element, table } from "../lib/portal/dom";

export interface LinkRow {
  label: string;
  detail?: string;
  compactPrefix?: string;
  /** What a screen reader says after the label and the detail, to tell similar links apart. */
  spoken?: string;
  /** A row without a page, such as the hotspots without a state, has no link. */
  href?: string;
  /** Null means that the number is not available, which is not the same as zero. */
  cells: readonly (string | number | null)[];
  /** The length of a bar beside the first number, from 0 to 1. */
  share?: number;
}

/** A table where each row opens a page. */
export function linkTable(caption: string, headings: readonly string[], rows: readonly LinkRow[], numeric: readonly number[],
  formatFirst = formatCount) {
  const grid = table(caption, headings, rows.map(({ label, detail, compactPrefix, spoken, href, cells, share }) => {
    const first = href === undefined ? element("span", label) : element("a", label);
    if (first instanceof HTMLAnchorElement) first.href = href!;
    if (detail) {
      const sub = element("small", detail);
      if (compactPrefix) sub.prepend(element("span", compactPrefix, "compact-prefix"));
      first.append(" ", sub);
    }
    if (spoken) first.setAttribute("aria-label", `${first.textContent}, ${spoken}`);
    return [first, ...cells.map((cell, i) => {
      if (typeof cell === "string") return cell;
      const number = element("span", cell === null ? unavailable : (i ? formatCount : formatFirst)(cell));
      if (cell === null) number.append(element("span", " Not available", "sr-only"));
      if (share === undefined || i) return number;
      const bar = element("i"), both = element("div", "", "share");
      bar.style.inlineSize = `${100 * share}%`;
      const room = element("span");
      room.append(bar);
      both.append(room, number);
      return both;
    })];
  }), numeric, { rowLinks: true, visuallyHideCaption: true });
  grid.classList.add("linked");
  return grid;
}
