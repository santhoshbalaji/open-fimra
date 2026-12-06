// Use round intervals while fitting the upper bound to the observed range.
export function countTicks(maximum: number) {
  if (maximum <= 4) return Array.from({ length: Math.max(1, maximum) + 1 }, (_, i) => i);
  const target = maximum / 4;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const step = Math.max(1, Math.round(magnitude * ([1, 2, 2.5, 5, 10].find(n => n * magnitude >= target * .8) ?? 10)));
  return Array.from({ length: Math.ceil(maximum / step) + 1 }, (_, i) => i * step);
}

// Charts keep their existing viewBox geometry. Compensate for its scale
// on text so the rendered axis labels are always 12 CSS pixels.
export function keepAxisTextSize(svg: SVGSVGElement) {
  const resize = new ResizeObserver(() => {
    const transform = svg.getScreenCTM();
    if (transform?.a) svg.style.setProperty("--chart-scale", String(Math.abs(transform.a)));
  });
  resize.observe(svg);
}
