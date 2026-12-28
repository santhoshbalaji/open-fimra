import { newestOrLast } from "../fire-map/last-publication";
import { openPublication, pagePublication, pointerUrl, type PublishedVersion, type Snapshot } from "../fire-map/publication";
import { pageHref } from "../pages";
export { words } from "./names";

export const periods = [
  ["last_24h", "Last 24 h"], ["last_7d", "Last 7 d"], ["season_to_date", "Season to date"],
] as const;
export type Period = typeof periods[number][0];

export interface Place {
  name: string;
  lgd_code: string;
  slug: string;
  url: string;
  state_lgd_code?: string;
  state_name?: string;
  map_bounds?: [west: number, south: number, east: number, north: number];
}
export type RankedCount = [code: string, count: number];
export interface Power {
  observations: number;
  with_frp: number;
  min_mw: number | null;
  max_mw: number | null;
  median_mw?: number | null;
}
interface Counts {
  map_detections: number;
  all_land_detections: number;
  observed_fire_days: number;
  frp_by_sensor_family: Record<string, Power>;
}
export interface Summary {
  place: Pick<Place, "name"> & Partial<Place>;
  periods: Record<Period, Counts>;
  daily: [date: string, values: number[]][];
  top_areas?: Record<Period, RankedCount[]>;
  top_districts?: Record<Period, [Place, number][]>;
}
type Dates = [start: string, endExclusive: string];
interface Coverage {
  start: string;
  end_exclusive: string;
  complete_days_end_exclusive: string;
  archive_start_utc: string;
  in_progress_day: string | null;
  partial: boolean;
  partial_reasons: string[];
  known_source_gaps: { from?: string; to?: string; since?: string; reason: string }[];
  comparison: {
    satellites: string[];
    previous_start_year: number | null;
    matched_days: number;
    current_ranges: Dates[];
    previous_ranges: Dates[];
  };
}
export interface SeasonBins {
  start_year: number;
  monthly: [month: string, values: number[] | null][];
  /** One count for each week since 1 November. A week without a full archive has none. */
  weekly_comparable?: (number | null)[];
  comparison: { viirs_map_detections: number; previous_viirs_map_detections: number } | null;
}
export interface NationalSeason extends SeasonBins {
  coverage: Coverage;
  area_season_template: string;
}
export interface AreaIndex {
  schema_version: number;
  as_of: string;
  current_season: number;
  season_series_start: string;
  season_series_end_exclusive: string;
  bin_columns: string[];
  india: string;
  states: Place[];
  state_summary_template: string;
  district_summary_template: string;
  district_registry_template: string;
  search: Record<string, string[]>;
  seasons: Record<string, string>;
  rights: string;
}

export function areaPath(place: Place) {
  const path = /^\/places\/([a-z0-9-]+-\d+)(?:\/([a-z0-9-]+-\d+))?$/.exec(place.url);
  return path && (path[2] ?? path[1]) === place.slug && place.slug.endsWith("-" + place.lgd_code)
    ? [path[1], path[2]].filter(Boolean).join("/") : null;
}

let staticPaths: Set<string> | undefined;
let routeManifest: Promise<void> | undefined;
export function preparePlaceLinks() {
  return routeManifest ??= fetch(pageHref("places") + "paths.json", { signal: AbortSignal.timeout(5_000) })
    .then(async response => {
      if (response.ok) staticPaths = new Set(await response.json() as string[]);
    }).catch(() => { /* Place links use the query route while the manifest is unavailable. */ });
}

export function placePathHref(path: string) {
  if (staticPaths?.has(path)) return pageHref("places") + path + "/";
  return pageHref("places") + "?" + new URLSearchParams({ place: path });
}

export function placeCodeHref(state: string, district?: string) {
  for (const path of staticPaths ?? []) {
    const [stateSlug, districtSlug] = path.split("/");
    if (stateSlug.endsWith("-" + state) && (district ? districtSlug?.endsWith("-" + district) : !districtSlug)) {
      return placePathHref(path);
    }
  }
  return placePathHref(district ? `${state}-${district}` : state);
}

export function placeHref(place: Place) {
  const path = areaPath(place);
  return path ? placePathHref(path) : pageHref("places");
}

export async function openAreas(version: PublishedVersion) {
  const { index, read, href } = await version.areas<AreaIndex>();
  if (index.schema_version !== 1 || index.as_of !== version.snapshot.map_as_of || !Array.isArray(index.states)) {
    throw new Error("Unsupported area index");
  }
  const column = (name: string) => {
    const position = index.bin_columns.indexOf(name);
    if (position === -1) throw new Error("Missing count column");
    return position;
  };
  const files = new Map<string, Promise<unknown>>();
  function shared<T>(path: string) {
    if (!files.has(path)) files.set(path, read<T>(path).catch(error => { files.delete(path); throw error; }));
    return files.get(path) as Promise<T>;
  }
  const summaryPath = (place: Place) => (place.state_lgd_code ? index.district_summary_template : index.state_summary_template)
    .replace("{lgd}", place.lgd_code);
  const areaSeasonPath = (place: Place, season: NationalSeason) => season.area_season_template
    .replace("{kind}", place.state_lgd_code ? "district" : "state")
    .replace("{lgd}", place.lgd_code).replace("{start_year}", String(season.start_year));
  return {
    index, version, column, href, summaryPath, areaSeasonPath,
    india: () => shared<Summary>(index.india),
    summary: (place: Place) => shared<Summary>(summaryPath(place)),
    districts: async (state: Place) => (
      await shared<{ places: Place[] }>(index.district_registry_template.replace("{lgd}", state.lgd_code))
    ).places,
    shard: async (prefix: string) => (await Promise.all((index.search[prefix] ?? []).map(path =>
      shared<{ places: Place[] }>(path)))).flatMap(file => file.places),
    season: (year: string) => shared<NationalSeason>(index.seasons[year]),
    seasons: () => Promise.all(Object.values(index.seasons).map(path => shared<NationalSeason>(path))),
    areaSeason: (place: Place, season: NationalSeason) => shared<SeasonBins>(areaSeasonPath(place, season)),
  };
}

export type Areas = Awaited<ReturnType<typeof openAreas>>;

const active = new Map<string, Promise<Areas>>();
export interface Opened<T> {
  areas: Areas;
  /** Undefined when some of the first files did not load. The page can still show the rest. */
  files?: T;
  /** Comes later, when `areas` is the last publication and not the newest. */
  newest?: Promise<{ areas: Areas; files: T }>;
}

/**
 * Open the newest publication with the files that a page shows first. While these are slow, open the last
 * publication that this browser loaded in full for that page. Every part of the page then uses the same one.
 */
export function openPage<T>(endpoint: string, page: string,
  first: (version: PublishedVersion, areas: Promise<Areas>) => Promise<T>, keep = true): Promise<Opened<T>> {
  if (!endpoint) return Promise.reject(new Error("Area publication is not configured"));
  let index: Promise<Areas> | undefined;
  const opening = newestOrLast(page, pointerUrl(endpoint, location.href).href, async last => {
    const version = last ? openPublication(endpoint, location.href).version(last as Snapshot) : await pagePublication(endpoint);
    const opened = openAreas(version);
    if (!last) index = opened;
    const [areas, files] = await Promise.all([opened, first(version, opened)]);
    return { areas, files, pointer: version.snapshot };
  }, keep).then(({ found: { areas, files }, newest }): Opened<T> => ({ areas, files, newest }), async error => {
    if (!index) throw error;
    return { areas: await index };
  });
  const areas = opening.then(opened => opened.areas);
  active.set(endpoint, areas);
  areas.catch(() => { if (active.get(endpoint) === areas) active.delete(endpoint); });
  return opening;
}

export function pageAreas(endpoint: string) {
  return active.get(endpoint) ?? openPage(endpoint, "areas", async () => null).then(({ areas }) => areas);
}

/** Bound connections when a page needs several independent summaries. */
export async function collect<T, R>(items: readonly T[], read: (item: T) => Promise<R>, width = 6) {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await read(items[i]);
    }
  }));
  return results;
}

export function displayPlace(name: string) {
  return name.replace(/\p{L}+/gu, (word, offset: number) => {
    const lower = word.toLocaleLowerCase("en-IN");
    if (offset && ["and", "of", "the", "in"].includes(lower)) return lower;
    return word === word.toUpperCase() || word === lower ? lower[0].toUpperCase() + lower.slice(1) : word;
  });
}
