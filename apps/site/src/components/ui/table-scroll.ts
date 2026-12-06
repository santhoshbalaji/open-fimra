function watchTable(scroller: HTMLElement) {
  const table = scroller.firstElementChild;
  if (!table) return;
  function measure() {
    const overflow = scroller.scrollWidth - scroller.clientWidth;
    scroller.toggleAttribute("data-overflow", overflow - Math.abs(scroller.scrollLeft) > 1);
    scroller.tabIndex = overflow > 1 ? 0 : -1;
  }
  const observer = new ResizeObserver(measure);
  observer.observe(scroller);
  observer.observe(table);
  scroller.addEventListener("scroll", measure, { passive: true });
  queueMicrotask(measure);
}
export { watchTable };
