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

export function table(caption: string, headings: readonly (string | HTMLElement)[], rows: readonly (readonly (string | number | HTMLElement)[])[], numeric: readonly number[] = numericColumns(rows, headings.length)) {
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
  const body = data.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    values.forEach((value, i) => {
      const cell = i === 0 ? element("th") : element("td");
      if (i === 0) cell.scope = "row";
      if (numeric.includes(i)) cell.className = "numeric-cell";
      cell.append(typeof value === "number" ? String(value) : value);
      row.append(cell);
    });
  }
  scroll.append(data);
  watchTable(scroll);
  return scroll;
}

export function tableFallback(caption: string, columns: readonly string[], rows: readonly (readonly string[])[]) {
  const details = element("details", "", "chart-table");
  details.append(element("summary", "View data table"), table(caption, columns, rows));
  return details;
}
