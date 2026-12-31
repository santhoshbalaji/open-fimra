import { numericColumns } from "../../components/ui/table-columns";
import { watchTable } from "../../components/ui/table-scroll";

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, text = "", className = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function graphic<K extends keyof SVGElementTagNameMap>(
  tag: K, attributes: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

export function link(label: string, href: string) {
  const node = element("a", label);
  node.href = href;
  return node;
}

/** Create a link only when its destination is known. Later updates keep the focused element. */
export function setLink(placeholder: HTMLAnchorElement | HTMLTemplateElement, href: string) {
  if (placeholder instanceof HTMLAnchorElement) {
    placeholder.href = href;
    return placeholder;
  }
  const anchor = element("a");
  for (const { name, value } of placeholder.attributes) anchor.setAttribute(name, value);
  anchor.hidden = false;
  anchor.href = href;
  anchor.append(placeholder.content);
  placeholder.replaceWith(anchor);
  return anchor;
}

type TableRows = readonly (readonly (string | number | HTMLElement)[])[];

interface TableOptions {
  stacked?: "cards" | "sortable" | "key-value";
  rowLinks?: boolean;
  visuallyHideCaption?: boolean;
}

export function table(
  caption: string, headings: readonly (string | HTMLElement)[], rows: TableRows,
  numeric: readonly number[] = numericColumns(rows, headings.length), options?: TableOptions,
) {
  const scroll = element("div", "", "data-table");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", caption);
  const data = element("table");
  if (options?.stacked) {
    scroll.dataset.stacked = options.stacked;
    data.setAttribute("role", "table");
  }
  const label = data.createCaption();
  label.textContent = caption;
  if (options?.visuallyHideCaption) label.className = "sr-only";
  const head = data.createTHead();
  const header = head.insertRow();
  if (options?.stacked) {
    head.setAttribute("role", "rowgroup");
    header.setAttribute("role", "row");
  }
  for (const [i, heading] of headings.entries()) {
    const cell = element("th");
    cell.scope = "col";
    if (options?.stacked) cell.setAttribute("role", "columnheader");
    if (numeric.includes(i)) cell.className = "numeric-cell";
    cell.append(heading);
    header.append(cell);
  }
  scroll.append(data);
  fillTableRows(data.createTBody(), rows, numeric, options);
  watchTable(scroll);
  return scroll;
}

function fillTableRows(
  body: HTMLTableSectionElement, rows: TableRows, numeric: readonly number[], options?: TableOptions,
) {
  const content = document.createDocumentFragment();
  const headings = options?.stacked && options.stacked !== "key-value" ? body.closest("table")?.tHead?.rows[0]?.cells : undefined;
  if (options?.stacked) body.setAttribute("role", "rowgroup");
  for (const values of rows) {
    const row = element("tr");
    if (options?.stacked) row.setAttribute("role", "row");
    if (options?.rowLinks && values[0] instanceof HTMLAnchorElement) row.dataset.rowLink = "";
    values.forEach((value, i) => {
      const cell = i === 0 ? element("th") : element("td");
      if (i === 0) cell.scope = "row";
      if (numeric.includes(i)) cell.className = "numeric-cell";
      if (options?.stacked) {
        cell.setAttribute("role", i === 0 ? "rowheader" : "cell");
        if (i && headings?.[i]) {
          const label = element("span", headings[i].textContent ?? "", "stacked-label");
          label.setAttribute("aria-hidden", "true");
          cell.append(label);
        }
      }
      cell.append(typeof value === "number" ? String(value) : value);
      row.append(cell);
    });
    content.append(row);
  }
  body.replaceChildren(content);
}
