import type { Place } from "../portal/areas";
import { patientFetch } from "./patience.ts";
import type { PublishedVersion } from "./publication";

/** One calendar month in India, such as 2025-03, in the list of months. */
export interface MonthRow {
  month: string;
  file: string;
  hotspots: number;
  other_land: number;
  large_fires: number;
  /** The newest data in a month that is not over. */
  until: string | null;
}
export interface DotFrame { zoom: number; left: number; top: number; width: number; height: number }
type Counts = [hotspots: number, otherLand: number, largeFires: number];
export interface MonthSummary {
  month: string;
  until: string | null;
  first_day: string;
  last_day: string;
  starts_at: string;
  hotspots: number;
  other_land: number;
  large_fires: number;
  days: number[];
  large_days: number[];
  states: [code: string, ...Counts][];
  no_state: Counts;
  top_districts: [Place, hotspots: number, largeFires: number][];
  dots: DotFrame & { count: number; file: string };
  boxes: string;
  state_files: Record<string, string>;
  /** The biggest large fires of India. A busy month has thousands. */
  biggest?: string;
  counts_file: { path: string; bytes: number };
}
type FireValues = [id: string, state: string | null, district: string | null, first: string, last: string, hotspots: number, lon: number, lat: number, most?: number];
interface StateFile {
  state: string | null;
  days?: number[];
  districts?: [code: string, ...Counts, days: number[]][];
  fires: FireValues[];
}
/** A large fire that a satellite last saw in the month. */
export interface MonthFire { id: string; month?: string; state?: string; district?: string; first: string; last: string; hotspots: number; at: [lon: number, lat: number];
  /** The most hotspots that one satellite pass saw in the fire. */
  most?: number }
export interface MonthDistrict { code: string; hotspots: number; otherLand: number; largeFires: number; days: number[] }
export interface MonthNumbers { summary: MonthSummary; hotspots: number; otherLand: number; largeFires: number; days: number[]; fires: MonthFire[]; districts: MonthDistrict[] }
interface BoxFile { west: number; south: number; steps: number; x: number[]; y: number[]; minutes: number[]; satellites: string[]; satellite: number[] }
export interface MonthBox { lon: Float64Array; lat: Float64Array; time: Float64Array; satellite: string[] }
/** The places with heat, as pixels of the world at the zoom of the frame. */
export interface Dots { frame: DotFrame; x: Uint16Array; y: Uint16Array }

const monthKey = /^20\d{2}-(0[1-9]|1[0-2])$/;
export const isMonth = (value: unknown): value is string => typeof value === "string" && monthKey.test(value);

const longMonth = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
export const monthName = (month: string) => longMonth.format(new Date(`${month}-01`));

/** The days of a month, or of the part of it that is over. */
export function monthDays({ first_day, days }: Pick<MonthSummary, "first_day">  & { days: readonly number[] }): [string, number][] {
  const start = Date.parse(first_day);
  return days.map((count, i) => [new Date(start + i * 86_400_000).toISOString().slice(0, 10), count]);
}

/** The large fires of a month, the biggest first. */
export function readFires(rows: readonly FireValues[], month?: string): MonthFire[] {
  return rows.map(([id, state, district, first, last, hotspots, lon, lat, most]): MonthFire =>
    ({ id, month, state: state ?? undefined, district: district ?? undefined, first, last, hotspots, at: [lon, lat], most })).sort(biggestFire);
}
export const newestFire = (a: { id: string; last: string }, b: { id: string; last: string }) => Date.parse(b.last) - Date.parse(a.last) || a.id.localeCompare(b.id);
type Size = Parameters<typeof newestFire>[0] & { hotspots: number };
export const biggestFire = (a: Size, b: Size) => b.hotspots - a.hotspots || newestFire(a, b);

export function readBox({ west, south, steps, x, y, minutes, satellites, satellite }: BoxFile, startsAt: string): MonthBox {
  let time = Date.parse(startsAt);
  return {
    lon: Float64Array.from(x, value => west + value / steps), lat: Float64Array.from(y, value => south + value / steps),
    time: Float64Array.from(minutes, step => time += step * 60_000), satellite: satellite.map(order => satellites[order]),
  };
}

/** The square degrees that hold a view, as the files name them. */
export function boxNames([west, south, east, north]: readonly number[]) {
  const names = [];
  for (let x = Math.floor(west); x <= Math.floor(east); x++) for (let y = Math.floor(south); y <= Math.floor(north); y++) names.push(`${x}_${y}`);
  return names;
}

/** Find the pixels with heat in a picture of one colour channel after another. They are white on black.
 * Safari gives back a black that is off by one step in many places, so only a bright pixel counts. */
export function readDots(data: ArrayLike<number>, frame: DotFrame): Dots {
  const x: number[] = [], y: number[] = [];
  for (let i = 0; i < frame.width * frame.height; i++) {
    if (data[i * 4] < 128) continue;
    x.push(frame.left + i % frame.width);
    y.push(frame.top + Math.floor(i / frame.width));
  }
  return { frame, x: Uint16Array.from(x), y: Uint16Array.from(y) };
}

async function decode(href: string, frame: DotFrame) {
  const response = await patientFetch(href);
  if (!response.ok) throw new Error("Picture unavailable");
  const image = await createImageBitmap(await response.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  if (image.width !== frame.width || image.height !== frame.height) throw new Error("Unexpected picture size");
  const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(image, 0, 0);
  return readDots(ctx.getImageData(0, 0, image.width, image.height).data, frame);
}

async function open(version: PublishedVersion) {
  if (!version.snapshot.months) return null;
  const index = await version.object<{ schema_version: number; months: MonthRow[]; download_days: Record<string, string> }>(
    version.snapshot.months, "months/index.json").read();
  if (index.schema_version !== 1 || !Array.isArray(index.months)) throw new Error("Unsupported list of months");
  const kept = new Map<string, Promise<unknown>>();
  function once<T>(key: string, load: () => Promise<T>) {
    if (!kept.has(key)) kept.set(key, load().catch(error => { kept.delete(key); throw error; }));
    return kept.get(key) as Promise<T>;
  }
  const file = <T>(path: string, name: string) => once(path, version.object<T>(path, name).read);
  // The newest first, as the choice of months shows them.
  const rows = index.months.filter(row => isMonth(row.month)).sort((a, b) => b.month.localeCompare(a.month));
  function month(key: string) {
    const row = rows.find(item => item.month === key);
    if (!row) return Promise.reject(new Error("This month has no files"));
    return file<MonthSummary>(row.file, "month.json");
  }
  async function stateFile(key: string, state: string) {
    const { state_files } = await month(key);
    if (!Object.hasOwn(state_files, state)) return null;
    return file<StateFile>(state_files[state], "state.json");
  }
  async function readState(key: string, code: string) {
    const found = await stateFile(key, code);
    return {
      days: found?.days ?? [], fires: readFires(found?.fires ?? [], key),
      districts: (found?.districts ?? []).map(([code, hotspots, otherLand, largeFires, days]): MonthDistrict => ({ code, hotspots, otherLand, largeFires, days })),
    };
  }
  return {
    rows,
    /** The last full day in UTC of a monthly download that still grows. */
    downloadDays: index.download_days ?? {},
    has: (key: string) => rows.some(row => row.month === key),
    month,
    /** The districts and large fires of a state. A state without heat has none. */
    state: readState,
    /** The numbers of India, a state or a district, with its large fires. India has only their number. */
    async numbers(key: string, place?: Pick<Place, "lgd_code" | "state_lgd_code">): Promise<MonthNumbers> {
      const summary = await month(key);
      if (!place) return { summary, hotspots: summary.hotspots, otherLand: summary.other_land, largeFires: summary.large_fires, days: summary.days, fires: [], districts: [] };
      const { days, fires, districts } = await readState(key, place.state_lgd_code ?? place.lgd_code);
      const none = summary.days.map(() => 0);
      if (!place.state_lgd_code) {
        const [, hotspots, otherLand, largeFires] = summary.states.find(([code]) => code === place.lgd_code) ?? ["", 0, 0, 0];
        return { summary, hotspots, otherLand, largeFires, days: days.length ? days : none, fires, districts };
      }
      const own = districts.find(({ code }) => code === place.lgd_code);
      return { summary, hotspots: own?.hotspots ?? 0, otherLand: own?.otherLand ?? 0, largeFires: own?.largeFires ?? 0, days: own?.days ?? none,
        fires: fires.filter(fire => fire.district === place.lgd_code), districts: [] };
    },
    /** The large fires of the month in one state, the biggest first. For India a busy month gives only its biggest ones, unless every one is asked for. */
    async fires(key: string, code?: string, every = false) {
      const { biggest, state_files } = await month(key);
      if (!code && !every && biggest) return readFires((await file<Pick<StateFile, "fires">>(biggest, "biggest.json")).fires, key);
      const lists = await Promise.all((code ? [code] : Object.keys(state_files)).map(async state => (await stateFile(key, state))?.fires ?? []));
      return readFires(lists.flat(), key);
    },
    async dots(key: string) {
      const { dots } = await month(key);
      return once(dots.file, () => decode(version.object(dots.file, "dots.png").href, dots));
    },
    /** The hotspots of one square degree, or nothing where there was no heat. */
    async box(key: string, name: string) {
      const summary = await month(key);
      const boxes = await file<Record<string, string>>(summary.boxes, "boxes.json");
      if (!Object.hasOwn(boxes, name)) return null;
      return once(`box ${boxes[name]}`, async () => readBox(await version.object<BoxFile>(boxes[name], "points.json").read(), summary.starts_at));
    },
    async countsFile(key: string) {
      const { counts_file: { path, bytes } } = await month(key);
      return { href: version.object(path, `hotspot-counts-${key}.csv`).href, bytes };
    },
  };
}
export type Months = NonNullable<Awaited<ReturnType<typeof open>>>;

const opened = new WeakMap<PublishedVersion, ReturnType<typeof open>>();
/** The past months of a publication. An older publication has none. */
export function openMonths(version: PublishedVersion) {
  const known = opened.get(version);
  if (known) return known;
  const task = open(version).catch(error => { opened.delete(version); throw error; });
  opened.set(version, task);
  return task;
}
