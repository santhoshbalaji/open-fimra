function watchTable(scroller: HTMLElement) {
  const table = scroller.firstElementChild;
  if (!table) return;
  function measure() {
    const horizontal = scroller.scrollWidth - scroller.clientWidth;
    const vertical = scroller.scrollHeight - scroller.clientHeight;
    scroller.toggleAttribute("data-overflow", horizontal - Math.abs(scroller.scrollLeft) > 1);
    scroller.tabIndex = horizontal > 1 || vertical > 1 ? 0 : -1;
  }
  const observer = new ResizeObserver(measure);
  observer.observe(scroller);
  observer.observe(table);
  scroller.addEventListener("scroll", measure, { passive: true });
  queueMicrotask(measure);
}

function stackKeyValueTable(scroller: HTMLElement) {
  scroller.dataset.keyValue = "";
  // Preserve table semantics when the phone layout changes CSS display roles.
  const roles = { table: "table", "thead, tbody": "rowgroup", tr: "row",
    "thead th": "columnheader", "tbody th": "rowheader", td: "cell" };
  for (const [selector, role] of Object.entries(roles)) {
    for (const node of scroller.querySelectorAll(selector)) node.setAttribute("role", role);
  }
  return scroller;
}

export { stackKeyValueTable, watchTable };
