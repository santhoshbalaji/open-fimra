function watchTable(scroller: HTMLElement) {
  const table = scroller.firstElementChild;
  if (!table) return;
  function measure() {
    const { clientWidth, clientHeight } = scroller;
    // A closed disclosure cannot tell us whether its table needs keyboard scrolling.
    if (!clientWidth || !clientHeight) return;
    const horizontal = scroller.scrollWidth - clientWidth;
    const vertical = scroller.scrollHeight - clientHeight;
    scroller.toggleAttribute("data-overflow", horizontal - Math.abs(scroller.scrollLeft) > 1);
    scroller.tabIndex = horizontal > 1 || vertical > 1 ? 0 : -1;
  }
  const observer = new ResizeObserver(measure);
  observer.observe(scroller);
  observer.observe(table);
  scroller.addEventListener("scroll", measure, { passive: true });
  queueMicrotask(measure);
}
export { watchTable };
