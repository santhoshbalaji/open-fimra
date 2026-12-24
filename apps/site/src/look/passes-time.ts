const hour = 3_600_000, day = 24 * hour, india = 5.5 * hour;

/** Who runs each satellite, in the order the lines are drawn. */
const satellites: readonly (readonly [name: string, provider: string])[] = [
  ["NOAA-20", "NOAA and NASA"], ["NOAA-21", "NOAA and NASA"], ["Suomi NPP", "NOAA and NASA"], ["Suomi-NPP", "NOAA and NASA"],
  ["Aqua", "NASA"], ["Terra", "NASA"],
  ["Sentinel-3A", "Copernicus"], ["Sentinel-3B", "Copernicus"],
];

/** One line for each satellite that saw the fire or passed over it later. */
export function lanes(names: readonly string[], meteosat = false) {
  const found = [...new Set(names.map(name => satellites.find(([known]) => name.startsWith(known))?.[0] ?? name.split(" ")[0]))];
  const place = (name: string) => { const i = satellites.findIndex(([known]) => known === name); return i < 0 ? satellites.length : i; };
  return [...found.sort((a, b) => place(a) - place(b)).map(name => ({ name, provider: satellites[place(name)]?.[1] ?? "" })),
    ...(meteosat ? [{ name: "Meteosat-9", provider: "EUMETSAT" }] : [])];
}

/** The first and last moment on the line, with a little room at both ends. */
export function timeRange(dates: readonly string[]) {
  const times = dates.map(date => Date.parse(date));
  const first = Math.min(...times), last = Math.max(...times);
  // One pass, or a few minutes, still needs a line with hours on it.
  const length = Math.max(last - first, 6 * hour);
  const middle = (first + last) / 2, half = length * .54;
  return { start: middle - half, end: middle + half };
}

const clock = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", timeStyle: "short", hourCycle: "h23" });
const date = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });

/** At most five round times in India, midnight first. */
export function ticks({ start, end }: { start: number; end: number }) {
  const step = [2, 3, 6, 12, 24, 48, 72, 120, 168, 336].map(hours => hours * hour).find(size => (end - start) / size <= 5)
    ?? Math.ceil((end - start) / (5 * 30 * day)) * 30 * day;
  const found = [];
  for (let at = Math.ceil((start + india) / step) * step - india; at <= end; at += step) {
    // A label at the very edge would be cut.
    const share = (at - start) / (end - start);
    if (share < .04 || share > .96) continue;
    found.push({ at, label: (at + india) % day ? clock.format(at) : date.format(at) });
  }
  return found;
}

/** A length of time in plain words. */
export function spanWords(length: number) {
  const hours = Math.round(length / hour);
  if (hours < 1) return "less than an hour";
  if (hours < 36) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return `${Math.round(length / day)} days`;
}
