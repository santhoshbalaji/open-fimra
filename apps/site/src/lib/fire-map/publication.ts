import type { Feature, FeatureCollection, MultiPolygon, Point, Position } from "geojson";
import type { Confidence } from "../map-symbols";
import { csvParse } from "d3-dsv";
import { hospitalTiles, type Hospital } from "../../look/hospitals.ts";
import type { AvailableOutlook } from "./outlook";

export const publicSources = { firms: "firms", noaa_nodd: "noaa", cdse: "sentinel3", lsasaf: "meteosat" } as const;
export type Source = keyof typeof publicSources;
export const ageBuckets = ["lt_6h", "6h_24h", "1d_3d", "3d_7d"] as const;
export const hour = 3_600_000;
export const ageHours = [0, 6, 24, 72] as const;
// Leave 590 KB of the 650 KB cold-load budget for the site and feed metadata.
export const initialDataBytes = 60_000;

export interface Snapshot {
  asset_layout?: 1;
  version: string;
  generated_at: string;
  map_as_of: string;
  manifest: string;
  rights: string;
  freshness: string;
  areas?: string;
  state_directory?: string;
  downloads?: string;
  recurrence?: string;
  briefs?: string;
  outlook?: string;
  recurrence_tiles?: string;
  daily_points?: Record<string, string>;
  hotspot_events?: string;
  fire_groups?: string;
  /** The public rule for large fires. The older rule has no name. */
  large_rule?: string;
  official_alerts?: string;
  official_alert_areas?: string;
  weather_forecast?: string;
  /** The calendar months in India that have files. */
  months?: string;
  /** Only on hosts with permission from the Forest Survey of India. */
  forest_units?: string;
  points_24h: string;
  points_7d: string;
  points_7d_bytes?: number;
  h3: Record<number, string>;
  map_budget: {
    overview_gzip_bytes: number;
    points_24h_gzip_bytes: number;
    overview_initial: boolean;
    points_24h_initial: boolean;
  };
}

/** A pre-fire alert from a public agency, in its own words. */
export interface OfficialAlert {
  id: string;
  sender: string;
  event: string;
  headline: string;
  instruction: string;
  area: string;
  sent: string;
  effective: string;
  expires: string;
  url: string;
  states: string[];
  districts: string[];
  /** How many shapes the agency sent. Older publications do not say. */
  shapes?: number;
}
const forecastFields = ["temperature_max_c", "rh_min_pct", "wind_max_km_h", "wind_from_deg", "gust_max_km_h", "rain_mm"] as const;
export interface Forecast {
  cycle_at: string;
  days: ({ date: string } & Record<typeof forecastFields[number], number>)[];
}
interface ForecastIndex { schema_version: number; step: number; tile_degrees: number; tiles: Record<string, string> }
interface ForecastTile { schema_version: number; cycle_at: string; days: string[]; fields: string[]; cells: Record<string, number[][]> }

/** The forest beat, range and division at the position of a fire. */
export interface ForestUnits { beat?: string; range?: string; division?: string; forest?: string; recorded?: boolean; credit: string }

interface HospitalIndex {
  schema_version: number;
  updated: string;
  credit: string;
  licence: string;
  kinds: string[];
  tile_degrees: number;
  /** States with enough hospitals on the list to say which ones are near. */
  states: string[];
  tiles: Record<string, string>;
}

export interface Hotspot {
  hotspot_id: string;
  observed_at: string;
  source: Source;
  confidence?: string;
  frp_mw?: number;
  satellite?: string;
  instrument?: string;
  tree_cover_share: number;
  state?: string;
  state_lgd_code?: string;
  district?: string;
  district_lgd_code?: string;
}

export type Hotspots = FeatureCollection<Point, Hotspot>;
export type HotspotFeature = Feature<Point, Hotspot>;
export type CellRow = [string, "in_tree_cover" | "outside_tree_cover" | "unclassified", Source, typeof ageBuckets[number], number];
interface CellFile { resolution: number; columns: string[]; rows: CellRow[] }
export interface Feed {
  source: Source;
  product: string;
  kind: string;
  status: string;
  last_success_at: string | null;
  newest_observation_at: string | null;
}
export interface Freshness {
  feeds: Feed[];
  as_of: string;
  enabled_sources?: Partial<Record<Source, boolean>>;
}
interface Rights {
  notice: string;
  derived_data: { license: string; url: string; credit: string };
  upstream: { id: string; dataset?: string; credit: string; terms: string; url: string }[];
}
interface Manifest { files: Record<string, { bytes: number; sha256: string }> }
interface AreaFiles { objects?: Record<string, string>; file_indexes?: Record<string, string> }
interface SourceRecord { id: string; source: Source; product: string; satellite: string; observed_at: string }
type Outline = Position[][][];
/** Hotspots whose satellite pixels touch, or lie within 100 m of each other. */
export interface FireGroup {
  id: string;
  lon: number;
  lat: number;
  hotspots: number;
  passes: number;
  first: string;
  last: string;
  tree_cover_share: number;
  members: string[];
  satellites?: string[];
  /** Large by the rule of this publication. */
  large?: boolean;
  state?: string;
  state_lgd_code?: string;
  district?: string;
  district_lgd_code?: string;
  frp_mw_max?: number;
  area_km2?: number;
  /** Coarse sensors have no outline, because their pixels are about 1 km wide. */
  outline?: Outline;
  steady?: boolean;
  /** The part seen in the last 24 hours. */
  day?: { hotspots: number; lon?: number; lat?: number; outline?: Outline };
  event?: string;
}
/** Picture tiles for the base map. They hold pixels, not boundary shapes. */
export interface IndiaMap { base: string; places: string; canopy: string; labels: string }
export type TerrainLayer = "terrain" | "tree";
export type TerrainUrls = Partial<Record<TerrainLayer, string>>;
export interface RecurrenceTotals { years: number; seasons: number }
interface RecurrenceSeason {
  id: number;
  label: string;
  first_day: string;
  last_day: string;
  complete: boolean;
  status: "partial" | "complete" | "in progress";
}
export interface RecurrenceIndex {
  schema_version: number;
  coverage: {
    first_year: number | null;
    last_year: number | null;
    satellites_by_year: Record<string, string[]>;
    seasons?: RecurrenceSeason[];
    complete_seasons?: number;
  };
  india: RecurrenceTotals;
  tiles: string | null;
  priority_seasons?: number[];
}

export const recurrenceComparisonNote = "While archive coverage is short, counts are best compared within the same area.";

export function recurrenceCoverageLabel(coverage: RecurrenceIndex["coverage"]) {
  const { first_year, last_year, seasons } = coverage;
  if (first_year === null) return "No VIIRS archive coverage.";
  if (!seasons) {
    return first_year === last_year ? `Loaded archive year ${first_year}.` : `Loaded archive years ${first_year}–${last_year}.`;
  }
  const [first] = seasons;
  const last = seasons.at(-1);
  if (!first || !last) return "No fire seasons in the loaded VIIRS archive.";

  function seasonLabel(season: RecurrenceSeason) {
    if (season.complete) return season.label;
    if (season === first && !season.first_day.endsWith("-11-01")) {
      const month = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(season.first_day));
      return `${season.label} (from ${month}, ${season.status})`;
    }
    return `${season.label} (${season.status})`;
  }
  const count = coverage.complete_seasons ?? seasons.filter(season => season.complete).length;
  const period = first === last ? `fire season ${seasonLabel(first)}` :
    `fire seasons from ${seasonLabel(first)} to ${seasonLabel(last)}`;
  return `Based on ${period}. ${count} complete ${count === 1 ? "season" : "seasons"}.`;
}

function memoize<K, V>(load: (key: K) => Promise<V>, limit = 16) {
  const cache = new Map<K, Promise<V>>();
  return (key: K) => {
    const existing = cache.get(key);
    if (existing) return existing;
    const task = load(key).catch(error => {
      if (cache.get(key) === task) cache.delete(key);
      throw error;
    });
    cache.set(key, task);
    if (cache.size > limit) cache.delete(cache.keys().next().value!);
    return task;
  };
}

export function pointerUrl(setting: string, page: string): URL {
  const url = new URL(setting, page);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid publication URL");
  if (!url.pathname.endsWith(".json")) url.pathname = url.pathname.replace(/\/?$/, "/latest.json");
  return url;
}

export function eventPointerUrl(setting: string, page: string): URL {
  const pointer = pointerUrl(setting, page);
  const base = new URL(/\/(areas|events)\/latest\.json$/.test(pointer.pathname) ? "../" : ".", pointer);
  return new URL("events/latest.json", base);
}

/** The Atom feed of new fires on the data host. */
export const fireFeedUrl = (setting: string, page: string) => new URL("changes/summary.atom", eventPointerUrl(setting, page)).href;

export function takeEarlyPointer(href: string) {
  const host = globalThis as typeof globalThis & { fimraEarlyPointer?: { url: string; response: Promise<Response> } };
  const early = host.fimraEarlyPointer;
  if (early?.url !== href) return undefined;
  delete host.fimraEarlyPointer;
  return early.response;
}

export function objectFilename(path: string) {
  const match = /^o\/([0-9a-f]{2})\/([0-9a-f]{64})-([a-zA-Z0-9][a-zA-Z0-9._-]*)$/.exec(path);
  return match?.[2].startsWith(match[1]) ? match[3] : undefined;
}

export function openPublication(setting: string, page: string, request = fetch) {
  const pointer = pointerUrl(setting, page);
  const root = new URL(pointer.pathname.endsWith("/areas/latest.json") ? "../" : ".", pointer);
  function url(path: string) {
    const target = new URL(path, root);
    if (target.origin !== root.origin || !target.pathname.startsWith(root.pathname)) {
      throw new Error("File is outside the publication root");
    }
    return target.href;
  }
  async function read(href: string, options?: RequestInit) {
    const response = await request(href, { signal: AbortSignal.timeout(20_000), ...options });
    if (!response.ok) throw new Error(`Publication returned HTTP ${response.status}`, { cause: response.status });
    return response;
  }
  async function json<T>(href: string, options?: RequestInit): Promise<T> {
    return (await read(href, options)).json();
  }

  return {
    async latest(revalidate = false) {
      const early = !revalidate && request === fetch ? takeEarlyPointer(pointer.href) : undefined;
      const response = await (early ?? read(pointer.href, { cache: revalidate ? "no-cache" : "default" }));
      if (!response.ok) throw new Error(`Publication returned HTTP ${response.status}`);
      const snapshot: Snapshot = await response.json();
      if (!snapshot.version || !Number.isFinite(Date.parse(snapshot.map_as_of)) ||
          !Number.isFinite(Date.parse(snapshot.generated_at))) throw new Error("Invalid publication pointer");
      return snapshot;
    },
    version(snapshot: Snapshot) {
      const manifestUrl = url(snapshot.manifest);
      const versionRoot = new URL(".", manifestUrl);
      const addressed = snapshot.asset_layout === 1;
      function versionUrl(path: string) {
        const target = new URL(path, versionRoot);
        if (!target.href.startsWith(versionRoot.href)) throw new Error("File is outside the current version");
        return target.href;
      }
      function asset(path: string | undefined, name: string) {
        if (!addressed) {
          const href = path && url(path);
          if (href !== versionUrl(name)) throw new Error("File is outside the current version");
          return href;
        }
        if (!path || objectFilename(path) !== name.split("/").at(-1)) throw new Error("Invalid publication object");
        return url(path);
      }
      const readAreaIndex = memoize((href: string) => json<AreaFiles>(href));
      const readFileIndex = memoize((href: string) => json<Record<string, string>>(href));
      async function areaHref(path: string, index: AreaFiles) {
        if (!addressed) return versionUrl(path);
        if (Object.hasOwn(index.objects ?? {}, path)) return asset(index.objects![path], path);
        const [, kind, code, district] = path.split("/");
        const group = kind === "district" && code ? "district-" + code.slice(0, 2)
          : kind === "recurrence" && code === "district" && district ? "recurrence-" + district.split(".")[0].slice(0, 2)
          : kind;
        const fileIndex = index.file_indexes?.[group];
        if (!fileIndex || !objectFilename(fileIndex)) throw new Error("Invalid area file");
        const paths = await readFileIndex(url(fileIndex));
        return asset(paths[path], path);
      }
      const dayUrl = (day: string) => addressed ? asset(snapshot.daily_points?.[day], "points.csv")
        : versionUrl(`daily/${day}/points.csv`);
      // A host can ignore Range and send the whole FlatGeobuf. In that case
      // read the index from those bytes, once, for all subsequent viewports.
      const weekSource = memoize(async (href: string) => {
        const response = await read(href, { headers: { Range: "bytes=0-7" } });
        return response.status === 206 ? href : new Uint8Array(await response.arrayBuffer());
      }, 1);
      const forecastIndex = memoize((href: string) => json<ForecastIndex>(href), 1);
      const forecastTile = memoize((href: string) => json<ForecastTile>(href), 8);
      const checks = memoize((href: string) => json<Freshness>(href), 1);
      const rightsFile = memoize((href: string) => json<Rights>(href));
      const dayFiles = memoize(async (day: string) => {
        const response = await read(dayUrl(day));
        return new Map(csvParse(await response.text()).map(record => [record.hotspot_id, record]));
      }, 8);
      const hotspotEvents = memoize((href: string) => json<Record<string, string>>(href), 1);
      const readRecurrence = memoize(async (href: string) => {
        const index = await json<RecurrenceIndex>(href);
        if (index.schema_version !== 1) throw new Error("Unsupported detection recurrence format");
        if (index.tiles && index.tiles !== "areas/recurrence/grid.pmtiles") {
          throw new Error("Invalid detection recurrence tiles");
        }
        return {
          index,
          tiles: index.tiles ? (addressed ? asset(snapshot.recurrence_tiles, index.tiles) : versionUrl(index.tiles)) : null,
          district: async (code: string) => {
            if (!/^\d+$/.test(code)) throw new Error("Invalid district LGD code");
            const name = `areas/recurrence/district/${code}.json`;
            const href = addressed ? await areaHref(name, await readAreaIndex(asset(snapshot.areas, "areas/index.json")))
              : versionUrl(name);
            return json<RecurrenceTotals>(href);
          },
        };
      }, 1);
      const readOutlook = memoize(async (href: string) => {
        const index = await json<AvailableOutlook | { schema_version: number; status: "unavailable" }>(href);
        if (index.schema_version !== 1 || index.status !== "available") return null;
        if (!Number.isFinite(Date.parse(index.expires_at)) || !Number.isFinite(Date.parse(index.model_run_at)) ||
            !Number.isFinite(index.grid_degrees) || index.grid_degrees <= 0 || index.class_names?.length !== 6 ||
            index.days?.length !== 3) throw new Error("Invalid outlook index");
        return { ...index, days: index.days.map(day => {
          if (!Number.isFinite(Date.parse(day.valid_at))) throw new Error("Invalid outlook day");
          return { ...day, tiles: asset(day.tiles, `fwi-${day.valid_at.slice(0, 10)}.pmtiles`) };
        }) };
      }, 1);
      return {
        snapshot, url, manifestUrl, freshnessUrl: url(snapshot.freshness), rightsUrl: url(snapshot.rights),
        object<T>(path: string, name: string) {
          if (objectFilename(path) !== name.split("/").at(-1)) throw new Error("Invalid publication object");
          const href = url(path);
          return { href, read: () => json<T>(href) };
        },
        stateDirectory<T>() {
          const path = snapshot.state_directory;
          if (!path) return null;
          return json<T>(asset(path, "areas/states.json"));
        },
        async areas<T>() {
          if (!snapshot.areas) throw new Error("Areas are unavailable in this publication");
          const index = await readAreaIndex(asset(snapshot.areas, "areas/index.json"));
          const href = (path: string) => areaHref(path, index);
          return { index: index as T, href, read: async <R>(path: string) => json<R>(await href(path)) };
        },
        fireGroups: memoize(async (_: "groups") => {
          const file = await json<{ schema_version: number; groups: FireGroup[] }>(asset(snapshot.fire_groups, "fire-groups.json"));
          if (file.schema_version !== 1 || !Array.isArray(file.groups)) throw new Error("Unsupported fire groups");
          return file.groups;
        }, 1),
        officialAlerts: memoize(async (_: "alerts") => {
          if (!snapshot.official_alerts) return [];
          const file = await json<{ schema_version: number; items: OfficialAlert[] }>(asset(snapshot.official_alerts, "official-alerts.json"));
          if (file.schema_version !== 1 || !Array.isArray(file.items)) throw new Error("Unsupported official alerts");
          return file.items.filter(item => item.url.startsWith("https://sachet.ndma.gov.in/"));
        }, 1),
        /** The exact shapes of the official alerts, by alert. */
        officialAreas: memoize(async (_: "areas") => {
          if (!snapshot.official_alert_areas) return new Map<string, Position[][][]>();
          const file = await json<FeatureCollection<MultiPolygon, { id: string }>>(asset(snapshot.official_alert_areas, "official-alert-areas.json"));
          if (file.type !== "FeatureCollection") throw new Error("Unsupported official alert areas");
          return new Map(file.features.map(({ properties, geometry }) => [properties.id, geometry.coordinates]));
        }, 1),
        /** Read the weather of the next days in the model cell that holds a position. */
        async forecastAt(lon: number, lat: number): Promise<Forecast | null> {
          if (!snapshot.weather_forecast) return null;
          const index = await forecastIndex(asset(snapshot.weather_forecast, "forecast/index.json"));
          if (index.schema_version !== 1) throw new Error("Unsupported weather forecast");
          const [north, east] = [lat, lon].map(value => Math.round(value / index.step) * index.step);
          const key = [north, east].map(value => Math.floor(value / index.tile_degrees) * index.tile_degrees).join("-");
          if (!Object.hasOwn(index.tiles, key)) return null;
          const tile = await forecastTile(asset(index.tiles[key], `forecast/${key}.json`));
          if (tile.schema_version !== 1 || forecastFields.some((name, place) => tile.fields[place] !== name)) {
            throw new Error("Unsupported weather forecast");
          }
          const cell = tile.cells[`${north.toFixed(2)},${east.toFixed(2)}`];
          return cell ? { cycle_at: tile.cycle_at, days: tile.days.map((date, day) => ({ date,
            ...Object.fromEntries(forecastFields.map((name, place) => [name, cell[day][place]])) }) as Forecast["days"][number]) } : null;
        },
        async forestOf(event: string): Promise<ForestUnits | null> {
          if (!snapshot.forest_units) return null;
          const index = await json<{ schema_version: number; credit: string; fires: Record<string, string> }>(
            asset(snapshot.forest_units, "forest/index.json"));
          if (index.schema_version !== 1) throw new Error("Unsupported forest names");
          const key = event.slice(-2, -1);
          if (!Object.hasOwn(index.fires, key)) return null;
          const { fires } = await json<{ fires: Record<string, Omit<ForestUnits, "credit">> }>(asset(index.fires[key], `forest/${key}.json`));
          return Object.hasOwn(fires, event) ? { ...fires[event], credit: index.credit } : null;
        },
        /** Read the public hospitals around a position, if the list covers its state well. */
        async hospitalsAround(position: readonly [number, number], state: number | string | null) {
          // Without this file the site shows no hospitals. Any other failure is worth another try.
          const index = await json<HospitalIndex>(url("hospitals/latest.json")).catch(error => {
            if (error.cause === 404) return null;
            throw error;
          });
          if (!index) return null;
          if (index.schema_version !== 1) throw new Error("Unsupported hospital list");
          if (!index.states.includes(String(state))) return null;
          const paths = hospitalTiles(position, index.tile_degrees).filter(key => Object.hasOwn(index.tiles, key));
          const tiles = await Promise.all(paths.map(key => json<{ hospitals: [string, number, number, number][] }>(url(index.tiles[key]))));
          const hospitals = tiles.flatMap(tile => tile.hospitals.map(([name, kind, lon, lat]): Hospital =>
            ({ name, kind: index.kinds[kind], at: [lon, lat] })));
          return { hospitals, updated: index.updated, credit: index.credit, licence: index.licence };
        },
        async indiaMap(): Promise<IndiaMap> {
          const files = await json<IndiaMap>(url("basemap/india/latest.json"));
          const { base, places, canopy, labels } = files;
          return { base: url(base), places: url(places), canopy: url(canopy), labels: url(labels) };
        },
        async terrain(): Promise<TerrainUrls> {
          const index = await json<TerrainUrls>(url("basemap/latest.json"), { cache: "no-cache" });
          const urls: TerrainUrls = {};
          for (const layer of ["terrain", "tree"] as const) {
            const path = index[layer];
            if (typeof path !== "string" || !path.endsWith(".pmtiles")) continue;
            try { urls[layer] = url(path); } catch { /* Skip invalid optional archives. */ }
          }
          return urls;
        },
        async outlook() {
          if (!addressed || !snapshot.outlook) return null;
          return readOutlook(asset(snapshot.outlook, "outlook/index.json"));
        },
        async outlookSummary<T>(name: string) {
          if (!addressed || !snapshot.areas || !/^areas\/(state|district)\/\d+\/outlook\.json$/.test(name)) {
            throw new Error("Invalid outlook area");
          }
          return json<T>(await areaHref(name, await readAreaIndex(asset(snapshot.areas, "areas/index.json"))));
        },
        async recurrence() {
          const path = snapshot.recurrence;
          if (!path) throw new Error("Detection recurrence is unavailable in this publication");
          return readRecurrence(asset(path, "areas/recurrence/index.json"));
        },
        async freshness() {
          const freshness = await checks(url(snapshot.freshness));
          if (!Array.isArray(freshness?.feeds)) throw new Error("Invalid source freshness");
          return freshness;
        },
        rights: () => rightsFile(url(snapshot.rights)),
        async downloadInventory(): Promise<Record<string, { bytes: number; sha256?: string }>> {
          if (snapshot.downloads) {
            const href = asset(snapshot.downloads, "downloads.json");
            if (addressed) return json<Manifest["files"]>(href);
            const files = await json<Record<string, number>>(href);
            return Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, { bytes }]));
          }
          return (await json<Manifest>(manifestUrl)).files;
        },
        async weekSize() {
          if (Number.isSafeInteger(snapshot.points_7d_bytes) && snapshot.points_7d_bytes! >= 0) return snapshot.points_7d_bytes;
          const { files } = await json<Manifest>(manifestUrl);
          const file = files["hotspots-7d.fgb"];
          return file?.bytes;
        },
        async weekCount() {
          const { readMetadata } = await import("flatgeobuf/generic");
          return (await readMetadata(url(snapshot.points_7d))).featuresCount;
        },
        async weekFile() {
          return new Uint8Array(await (await read(url(snapshot.points_7d))).arrayBuffer());
        },
        download(path: string, sha256?: string) {
          if (!/^(daily\/\d{4}-\d{2}-\d{2}|monthly\/\d{4}-\d{2})\/(points\.(csv|geoparquet)|aggregates\.(csv|parquet)|README\.txt)$/.test(path)) {
            throw new Error("Invalid download path");
          }
          if (!addressed) return versionUrl(path);
          if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid download checksum");
          return url(`o/${sha256.slice(0, 2)}/${sha256}-${path.split("/").at(-1)}`);
        },
        cells: memoize(async (resolution: number) => {
          const { rows, columns } = await json<CellFile>(url(snapshot.h3[resolution]));
          if (columns.join(",") !== "h3_cell,tree_cover_class,source,age,count") throw new Error("Unsupported H3 columns");
          return rows;
        }),
        dayPoints: memoize(async (_: "points") => {
          const collection = await json<Hotspots>(url(snapshot.points_24h));
          if (collection.type !== "FeatureCollection" || !Array.isArray(collection.features)) {
            throw new Error("Invalid hotspot collection");
          }
          return collection.features.filter(isHotspot);
        }),
        weekPoints: memoize(async (bounds: string) => {
          const { deserialize } = await import("flatgeobuf/geojson");
          const [minX, minY, maxX, maxY] = bounds.split(",").map(Number);
          const features: HotspotFeature[] = [];
          const weeklyUrl = url(snapshot.points_7d);
          try {
            for await (const feature of deserialize(await weekSource(weeklyUrl), {
              rect: { minX, minY, maxX, maxY },
            })) {
              if (isHotspot(feature)) features.push(feature);
            }
          } catch (error) {
            // GDAL omits the spatial index from an empty FlatGeobuf.
            if (!(error instanceof Error) || !error.message.startsWith("No index found")) throw error;
            const { readMetadata } = await import("flatgeobuf/generic");
            if ((await readMetadata(weeklyUrl)).featuresCount !== 0) throw error;
          }
          return features;
        }, 8),
        async detail(point: Hotspot) {
          const day = new Date(point.observed_at).toISOString().slice(0, 10);
          const record = (await dayFiles(day)).get(point.hotspot_id);
          if (!record) throw new Error("Observation is absent from the daily file");
          return { record, linked: JSON.parse(record.source_records ?? "[]") as SourceRecord[],
            download: dayUrl(day) };
        },
        recordsForDay(day: string) {
          return dayFiles(day);
        },
        async hotspotEvent(id: string) {
          if (!snapshot.hotspot_events) return;
          const path = asset(snapshot.hotspot_events, "hotspot-events.json");
          const ids = await hotspotEvents(path);
          const event = ids[id];
          if (typeof event === "string" && /^IN-[0-9]{4}-[A-Z2-7]{26}$/.test(event)) return event;
        },
      };
    },
  };
}

export type PublishedVersion = ReturnType<ReturnType<typeof openPublication>["version"]>;

// The summary, download links and credits on a page use the same version.
export const pagePublication = memoize(async (setting: string) => {
  const publisher = openPublication(setting, location.href);
  return publisher.version(await publisher.latest());
});

function isHotspot(feature: unknown): feature is HotspotFeature {
  const point = feature as HotspotFeature;
  return point?.geometry?.type === "Point" && point.geometry.coordinates.length >= 2 &&
    point.geometry.coordinates.every(Number.isFinite) && Object.hasOwn(publicSources, point.properties?.source) &&
    typeof point.properties.hotspot_id === "string" && Number.isFinite(Date.parse(point.properties.observed_at)) &&
    Number.isFinite(point.properties.tree_cover_share);
}

export function confidenceClass(raw?: string): Confidence {
  const text = raw?.trim().toLowerCase();
  if (text === "high" || text === "h") return "high";
  if (text === "nominal" || text === "n" || text === "medium") return "nominal";
  if (text && /^\d+(\.\d+)?$/.test(text)) {
    const percent = Number(text);
    if (percent >= 80) return "high";
    if (percent >= 30) return "nominal";
  }
  return "low";
}

export function initialLayers(snapshot: Snapshot) {
  const budget = snapshot.map_budget;
  const overview = budget.overview_initial && budget.overview_gzip_bytes <= initialDataBytes;
  return { overview, points: overview && budget.points_24h_initial &&
    budget.points_24h_gzip_bytes + budget.overview_gzip_bytes <= initialDataBytes };
}
