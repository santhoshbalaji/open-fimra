/** Without data for this long, a page says so. */
export const slowAfter = 4_000;
export const slowWords = "The data is slow to load. We keep trying.";

/** Say that the data is slow in the place of "Loading…". The returned function ends the wait. */
export function sayWhenSlow(line: HTMLElement | null | undefined) {
  if (!line) return () => {};
  const before = line.textContent;
  const timer = setTimeout(() => { line.textContent = slowWords; }, slowAfter);
  return () => {
    clearTimeout(timer);
    if (line.textContent === slowWords) line.textContent = before;
  };
}
