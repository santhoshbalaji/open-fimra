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

type TableRows = readonly (readonly (string | number | HTMLElement)[])[];

export function table(caption: string, headings: readonly (string | HTMLElement)[], rows: TableRows, numeric: readonly number[] = numericColumns(rows, headings.length)) {
  const scroll = element("div", "", "data-table");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", caption);
  const data = element("table");
  data.createCaption().textContent = caption;
  const header = data.createTHead().insertRow();
  for (const [i, heading] of headings.entries()) {
    const cell = element("th");
    cell.scope = "col";
    if (numeric.includes(i)) cell.className = "numeric-cell";
    cell.append(heading);
    header.append(cell);
  }
  data.createTBody();
  writeTableRows(data, rows, numeric);
  scroll.append(data);
  watchTable(scroll);
  return scroll;
}

export function writeTableRows(data: HTMLTableElement, rows: TableRows, numeric: readonly number[]) {
  const body = data.tBodies[0];
  const content = document.createDocumentFragment();
  const headings = data.tHead?.rows[0].cells;
  const stacked = data.hasAttribute("data-stacked");
  for (const values of rows) {
    const row = element("tr");
    if (stacked) row.setAttribute("role", "row");
    values.forEach((value, i) => {
      const cell = i === 0 ? element("th") : element("td");
      if (i === 0) cell.scope = "row";
      if (numeric.includes(i)) cell.className = "numeric-cell";
      cell.append(typeof value === "number" ? String(value) : value);
      if (stacked) {
        cell.setAttribute("role", i === 0 ? "rowheader" : "cell");
        if (i && headings?.[i]) {
          const label = element("span", headings[i].textContent ?? "", "table-cell-label");
          label.setAttribute("aria-hidden", "true");
          cell.prepend(label);
        }
      }
      row.append(cell);
    });
    content.append(row);
  }
  body.replaceChildren(content);
}

export function tableFallback(caption: string, columns: readonly string[], rows: readonly (readonly string[])[]) {
  const details = element("details", "", "chart-table");
  details.append(element("summary", "View data table"), table(caption, columns, rows));
  return details;
}
