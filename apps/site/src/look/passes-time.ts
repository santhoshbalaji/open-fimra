import { samePass } from "../lib/dossier/one-pass.ts";
import type { PassRow } from "../lib/dossier/passes";

const hour = 60 * 60_000, day = 24 * hour;

/** Who runs each satellite. */
const providers: Record<string, string> = {
  "NOAA-20": "NOAA and NASA", "NOAA-21": "NOAA and NASA", "Suomi NPP": "NOAA and NASA",
  Aqua: "NASA", Terra: "NASA", "Sentinel-3A": "Copernicus", "Sentinel-3B": "Copernicus", "Meteosat-9": "EUMETSAT",
};
export const providerOf = (satellite: string) => providers[satellite] ?? "";

/** The name without its instrument. */
export const satelliteOf = ({ satellite }: Pick<PassRow, "satellite">) => satellite.replace(/ (VIIRS|MODIS|SLSTR)$/, "");

/** A later pass. It has hotspots near the fire when it is beside. */
export interface Later { date: string; satellite: string; beside?: boolean }

type Published = readonly (readonly [date: string, satellite: string])[];

/**
 * Passes after the last sighting that did not see the fire, oldest first.
 * Older records can hold one pass twice, or the pass that saw the fire.
 */
export function laterPasses(passes: readonly PassRow[], empty: Published = [], beside: Published = []) {
  const near = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) <= samePass;
  const later: Later[] = [];
  const published = [...beside.map(pass => ({ pass, kind: { beside: true } })), ...empty.map(pass => ({ pass, kind: {} }))];
  for (const { pass: [date, satellite], kind } of published) {
    if (passes.some(pass => satelliteOf(pass) === satellite && near(pass.date, date))) continue;
    if (!later.some(other => other.satellite === satellite && near(other.date, date))) later.push({ date, satellite, ...kind });
  }
  return later.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

/** The first time of the satellite pass that each look belongs to. */
export function passStarts(looks: readonly { satellite: string; date: string }[]) {
  const starts = Array<string>(looks.length), latest = new Map<string, { time: number; start: string }>();
  for (const [i, { satellite, date }] of [...looks.entries()].sort(([, a], [, b]) => Date.parse(a.date) - Date.parse(b.date))) {
    const last = latest.get(satellite), time = Date.parse(date);
    starts[i] = last && time - last.time <= samePass ? last.start : date;
    latest.set(satellite, { time, start: starts[i] });
  }
  return starts;
}

const keys = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", dateStyle: "short" });
const names = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
const clock = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", timeStyle: "short", hourCycle: "h23" });
export const dayName = (date: string | number) => names.format(new Date(date));
export const clockTime = (date: string) => clock.format(new Date(date));

export interface PassDay { name: string; short: string; seen: number[]; later: Later[]; scans: string[] }

/** Every day in India from the first sighting to the last pass. A long record leaves out its empty days. */
export function passDays(oldestFirst: readonly PassRow[], later: readonly Later[], scans: readonly string[] = []) {
  const times = [...oldestFirst, ...later].map(({ date }) => Date.parse(date)).concat(scans.map(date => Date.parse(date)));
  const days = new Map<string, PassDay>();
  const dayOf = (time: number) => {
    const key = keys.format(time);
    let found = days.get(key);
    if (!found) days.set(key, found = { name: dayName(time), short: dayName(time), seen: [], later: [], scans: [] });
    return found;
  };
  const first = Math.min(...times), last = Math.max(...times);
  if (last - first < 31 * day) for (let time = first; time < last; time += day) dayOf(time);
  else for (const time of [...times].sort((a, b) => a - b)) dayOf(time);
  dayOf(last);
  oldestFirst.forEach(({ date }, i) => dayOf(Date.parse(date)).seen.push(i));
  for (const pass of later) dayOf(Date.parse(pass.date)).later.push(pass);
  for (const date of [...scans].sort()) dayOf(Date.parse(date)).scans.push(date);
  const all = [...days.values()];
  // Only the first day of each month needs the month when there are many.
  if (all.length > 8) all.forEach((one, i) => {
    const [number, month] = one.name.split(" ");
    if (i && all[i - 1].name.split(" ")[1] === month) one.short = number;
  });
  return all;
}

const join = (words: readonly string[]) => words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** Which satellites saw the fire, how often, and who runs them. */
export function seenBy(passes: readonly PassRow[]) {
  const counts = new Map<string, number>();
  for (const pass of passes) counts.set(satelliteOf(pass), (counts.get(satelliteOf(pass)) ?? 0) + 1);
  const groups = new Map<string, string[]>();
  for (const [name, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    const provider = providerOf(name);
    groups.set(provider, [...groups.get(provider) ?? [], passes.length > 1 ? `${name} (${count})` : name]);
  }
  return `By ${[...groups].map(([provider, found]) => join(found) + (provider && `, run by ${provider}`)).join("; and ")}.`;
}

/** A length of time in plain words. */
export function spanWords(length: number) {
  const hours = Math.round(length / hour);
  if (hours < 1) return "less than an hour";
  if (hours < 36) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return `${Math.round(length / day)} days`;
}
