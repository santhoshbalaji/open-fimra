import { element } from "../lib/portal/dom";

/** A row that opens to show more. */
export function fold(title: string, ...nodes: (Node | string)[]) {
  const row = element("details");
  const body = element("div");
  body.append(...nodes);
  row.append(element("summary", title), body);
  return row;
}

/** Turn a section with a heading into a row that opens. */
export function foldSection(section: HTMLElement) {
  const [heading, ...content] = section.children;
  return fold(heading.textContent ?? "", ...content);
}
