import type { MultiPolygon, Polygon } from "geojson";
import { dossierPublication, groundReportsEnabled } from "../fire-map/config";
import { newestOrLast, type Pointer } from "../fire-map/last-publication";
import { patientFetch, tryLimit } from "../fire-map/patience";
import { eventPointerUrl, objectFilename } from "../fire-map/publication";
import { collect } from "../portal/areas";
import { dossierCopy } from "./copy";

const pointer = eventPointerUrl(dossierPublication, location.href);
const base = new URL("../", pointer);
const eventId = /^IN-[0-9]{4}-[A-Z2-7]{26}$/;
const hash = /^[0-9a-f]{64}$/;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export type Outline = Polygon | MultiPolygon;
export type Range = [number, number];
export type Tier = "sighting" | "tracked" | "large" | "persistent_stationary_heat";
export type Sensor = "VIIRS" | "MODIS" | "SLSTR";
export type Revision = "initial" | "late_data" | "merge" | "split" | "correction" | "coverage";
export type Band = "under_500_m" | "500_m_to_2_km" | "2_to_5_km" | "5_km_or_more";
export type SettlementBand = "under_1_km" | "1_to_2_km" | "2_to_5_km" | "5_to_10_km" | "10_km_or_more";
export interface Pass {
  observed_at: string;
  satellite: string | null;
  viirs_count: number;
  outline?: Outline;
}
interface Frp {
  instrument: Sensor;
  satellite: string;
  source: string;
  product: string;
  observed_at: string;
  median_mw: number | null;
  max_mw: number | null;
  sum_mw?: number | null;
  valid_count: number;
  missing_count: number;
}
export interface Weather {
  sample_count: number;
  source?: "noaa_gfs" | "era5_land";
  credit?: string;
  wind_speed_min_m_s?: number | null;
  wind_speed_max_m_s?: number | null;
  wind_from?: { start_deg: number; clockwise_span_deg: number } | null;
  rh_min_pct?: number | null;
  temperature_max_c?: number | null;
  rain_24h_mm?: number | null;
  rain_72h_mm?: number | null;
  rain_end_at?: string | null;
}
export interface ImageryDay {
  date: string;
  snapshots: { layer: string; url: string }[];
}
export interface Imagery {
  credit: string;
  before?: ImageryDay;
  after?: ImageryDay;
}
export interface Meteosat {
  slot_minutes: 15;
  pixel_count: number;
  first_detected_at: string;
  last_detected_at: string;
  rows: { observed_at: string; pixel_count: number; sum_mw: number | null; missing_frp_count: number }[];
  partial: boolean;
}
export interface Credit {
  id?: string;
  dataset: string;
  credit: string;
  acknowledgement?: string;
  changes?: string;
  url?: string;
  citation_url?: string;
  methodology_url?: string;
  license_url?: string;
  disclaimer_url?: string;
  consortium_url?: string;
}
export interface Detail {
  version: number;
  passes?: { rows: Pass[]; partial: boolean };
  overview?: Outline;
  overview_partial?: boolean;
  frp?: { rows: Frp[]; partial: boolean };
  meteosat?: Meteosat;
  coverage?: {
    cloud?: "unknown";
    sky_counts?: { clear: number; cloudy: number; unknown: number };
    delivered_no_detection?: number;
    missed_or_not_delivered?: number;
    /** The time and satellite of each pass that sent data without this fire. */
    not_seen_passes?: [string, string][];
    /** Later passes with hotspots near this fire that did not join it. Older records do not have this list. */
    beside_passes?: [string, string][];
  };
  progression?: { reason?: string; partial?: boolean; steps?: {
    from_at: string; to_at: string; sector: string; bearing_deg: Range; distance_km: Range; rate_km_per_day: Range;
  }[] };
  context?: {
    sampling_version: string | null;
    sampled_footprints: number;
    terrain?: { elevation_m?: Range; slope_deg?: Range; aspect_deg?: Range };
    land_cover_shares?: Record<string, number>;
    settlement_band?: SettlementBand;
  };
  fixed_heat?: { band: Band; version: string | null };
  weather?: Weather;
  weather_file?: string;
  imagery?: Imagery;
  optical_imagery?: string;
  history: { revision: number; reason: Revision; recorded_at: string }[];
  credits: Credit[];
}
export interface EventSummary {
  schema_version: 1;
  kind: "event";
  id: string;
  tier: Tier;
  revision: number;
  revision_reason: Revision;
  tracking_version: string;
  first_seen: string;
  last_seen: string;
  district_name: string | null;
  state_name: string | null;
  district_lgd_code: number | null;
  state_lgd_code: number | null;
  viirs_count: number;
  tree_cover_share: number;
  pass_count_by_sensor: Partial<Record<Sensor, number>>;
  frp_by_sensor: Partial<Record<Sensor, {
    satellite: string | null; source: string; product: string | null; max: number | null; count: number;
  }[]>>;
  footprint?: { file: string; partial: boolean } | null;
  status: { key: string; count: number };
  dossier?: Detail;
}

interface Tombstone { schema_version: 1; id: string; kind: "merged"; survivor: string }
export type FireRow = Pick<EventSummary, "id" | "state_name" | "district_name" | "first_seen" | "last_seen" | "viirs_count"> & {
  tier: "tracked" | "large";
  location?: [lng: number, lat: number];
};

interface EventPointer extends Pointer {
  generated_at?: string;
  events?: {
    schema_version: number;
    id_index: string;
    id_split_prefixes?: string[];
    directory?: string;
    listing?: string;
  };
}

export function validId(value: string | null): value is string {
  return value !== null && eventId.test(value);
}

function token(id: string) {
  // The publisher indexes the 16 decoded Base32 bytes, two hex digits at a time.
  let bytes = "", value = 0, bits = 0;
  for (const digit of id.slice(8)) {
    value = (value << 5) | alphabet.indexOf(digit);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes += ((value >> bits) & 255).toString(16).padStart(2, "0");
    }
  }
  return bytes;
}

class ImmutableObjectUnavailable extends Error {}

async function read<T>(path: string, optional = false, reload = false, request = patientFetch): Promise<T | null> {
  const url = new URL(path, base);
  const response = await request(url.href, { credentials: "omit", cache: reload ? "reload" : "default" }).catch(error => {
    // A pruned object can return a 404 without CORS headers, which Fetch
    // reports as a network error to a cross-origin reader.
    if (!optional && error instanceof TypeError) throw new ImmutableObjectUnavailable();
    throw error;
  });
  if (response.status === 404 || response.status === 410) {
    if (optional) return null;
    throw new ImmutableObjectUnavailable();
  }
  if (!response.ok) throw new Error("Publication unavailable");
  return response.json();
}

export interface GroundReport {
  agency: string;
  outcome: keyof typeof dossierCopy.groundOutcomes;
  verified_on: string;
  area_class?: keyof typeof dossierCopy.groundAreas;
}

async function readGroundReports(path: string, id: string) {
  const data = await read<{ schema_version: number; event_id: string; reports: GroundReport[] }>(path, true);
  if (data?.schema_version !== 1 || data.event_id !== id || !Array.isArray(data.reports) || data.reports.length > 16) return [];
  return data.reports.filter(item => item && typeof item.agency === "string" && item.agency.length > 0 &&
    item.agency.length <= 200 && Object.hasOwn(dossierCopy.groundOutcomes, item.outcome) &&
    typeof item.verified_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.verified_on) &&
    Number.isFinite(Date.parse(item.verified_on)) &&
    (item.area_class === undefined || Object.hasOwn(dossierCopy.groundAreas, item.area_class)));
}

interface Shard {
  ids?: Record<string, string>;
  weather?: string[];
  ground_reports?: Record<string, string>;
  split?: boolean;
  prefixes?: Record<string, string>;
}

async function lookupShard(index: string, id: string, splits?: string[], allowMissing = false) {
  const prefix = token(id);
  if (objectFilename(index) === "id-index.json") {
    for (let offset = 0; offset <= prefix.length; offset += 2) {
      const shard = await read<Shard>(index);
      if (shard?.ids) return shard;
      if (!shard?.prefixes) throw new Error("Invalid ID index");
      const child = shard.prefixes[prefix.slice(offset, offset + 2)];
      if (child === undefined) return null;
      if (objectFilename(child) !== "id.json") throw new Error("Invalid ID shard reference");
      index = child;
    }
  } else {
    const firstSize = Array.isArray(splits) && splits.includes(prefix.slice(0, 2)) ? 4 : 2;
    for (let size = firstSize; size <= prefix.length; size += 2) {
      const shard = await read<Shard>(index + prefix.slice(0, size) + ".json", allowMissing);
      if (allowMissing && !shard) return null;
      if (shard?.split === true) continue;
      if (shard?.ids) return shard;
      break;
    }
  }
  throw new Error("Invalid ID shard");
}

async function idIndex(reload = false, last?: Pointer) {
  const snapshot = last as EventPointer | undefined ?? await read<EventPointer>("events/latest.json", true, reload);
  if (!snapshot?.events) throw new Error("Catalogue unavailable");
  const { schema_version, id_index: index, id_split_prefixes: splits, directory, listing } = snapshot.events;
  if (schema_version !== 1 ||
      (objectFilename(index) !== "id-index.json" && !/^v\/[0-9a-f]{64}\/events\/id\/$/.test(index))) {
    throw new Error("Invalid catalogue");
  }
  return { pointer: snapshot as Pointer, index, splits, directory, listing, asOf: snapshot.map_as_of, updatedAt: snapshot.generated_at };
}

function isFireRow<T extends Partial<EventSummary>>(row: T): row is T & FireRow {
  return (row.tier === "tracked" || row.tier === "large") && validId(row.id ?? null) &&
    Number.isFinite(Date.parse(row.first_seen ?? "")) && Number.isFinite(Date.parse(row.last_seen ?? "")) &&
    typeof row.viirs_count === "number" && Number.isSafeInteger(row.viirs_count) && row.viirs_count >= 0;
}

/** Many of the 256 files of a legacy index can be missing, so do not ask for them again. */
const askOnce: typeof patientFetch = (href, options) => fetch(href, { ...options, signal: AbortSignal.timeout(tryLimit) });

async function indexEntries(index: string, splits?: string[]) {
  const entries = new Map<string, string>();
  const visited = new Set<string>();
  const addressed = objectFilename(index) === "id-index.json";
  const prefixes = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
  const splitPrefixes = new Set(Array.isArray(splits) ? splits : []);
  let paths = addressed ? [index] : prefixes.flatMap(prefix => splitPrefixes.has(prefix)
    ? prefixes.map(suffix => index + prefix + suffix + ".json") : [index + prefix + ".json"]);
  for (let depth = 0; paths.length && depth <= 16; depth++) {
    const next = new Set<string>();
    await collect(paths, async path => {
      visited.add(path);
      const shard = await read<Shard>(path, !addressed, false, addressed ? patientFetch : askOnce).catch(error => {
        // A legacy split may omit empty prefixes. Some hosts omit CORS on 404.
        if (!addressed && error instanceof TypeError) return null;
        throw error;
      });
      if (!shard) return;
      for (const [id, key] of Object.entries(shard.ids ?? {})) {
        if (validId(id) && hash.test(key)) entries.set(id, key);
      }
      if (addressed && shard.prefixes) {
        for (const child of Object.values(shard.prefixes)) {
          if (objectFilename(child) !== "id.json") throw new Error("Invalid ID shard reference");
          if (!visited.has(child)) next.add(child);
        }
      } else if (!addressed && shard.split) {
        for (const prefix of prefixes) next.add(path.slice(0, -5) + prefix + ".json");
      }
    });
    paths = [...next].filter(path => !visited.has(path));
  }
  return entries;
}

/** Every published fire, from the newest publication or, while that is slow, from the last one. */
export async function listFires(reload = false) {
  return (await newestOrLast("fires", pointer.href, last => readFires(reload, last))).found;
}

async function readFires(reload: boolean, last?: Pointer) {
  const { pointer, index, splits, listing, directory, asOf, updatedAt } = await idIndex(reload, last);
  if (directory && objectFilename(directory) === "directory.json") {
    const record = await read<{ schema_version: number; items: FireRow[] }>(directory);
    if (record?.schema_version !== 1 || !Array.isArray(record.items)) throw new Error("Invalid fire directory");
    return { pointer, items: record.items.filter(isFireRow), asOf, updatedAt };
  }

  // Existing snapshots have a short recent listing. Use it for tier hints,
  // then read the pinned ID index to include older published large fires.
  const [entries, recent] = await Promise.all([
    indexEntries(index, splits),
    listing && objectFilename(listing) === "listing.json"
      ? read<{ items: Pick<EventSummary, "id" | "tier">[] }>(listing).catch(() => null) : null,
  ]);
  const ignored = new Set(recent?.items.filter(row => row.tier !== "tracked" && row.tier !== "large").map(row => row.id));
  const records = await collect([...entries].filter(([id]) => !ignored.has(id)), ([id, key]) =>
    read<EventSummary | Tombstone>(`v/${key}/events/${id}/summary.json`, true));
  const cutoff = Date.parse(asOf ?? updatedAt ?? "");
  const localDate = new Date(cutoff + 19_800_000);
  const seasonYear = localDate.getUTCFullYear() - Number(localDate.getUTCMonth() < 10);
  const seasonStart = Date.UTC(seasonYear, 10, 1) - 19_800_000;
  const items = records.filter((row): row is EventSummary => row?.kind === "event").filter(isFireRow)
    .filter(row => row.tier === "large" || !Number.isFinite(seasonStart) || Date.parse(row.last_seen) >= seasonStart);
  return { pointer, items, asOf, updatedAt };
}

export async function publishedFireId(id: string) {
  if (!validId(id)) return false;
  const { index, splits } = await idIndex();
  const shard = await lookupShard(index, id, splits, true);
  return hash.test(shard?.ids?.[id] ?? "");
}

async function resolve(id: string, reload = false, last?: Pointer) {
  const { pointer, index, splits, asOf, updatedAt } = await idIndex(reload, last);
  const visited = new Set<string>();
  while (visited.size < 8 && !visited.has(id)) {
    visited.add(id);
    // Refresh the pointer before treating a missing legacy shard as an empty prefix.
    const shard = await lookupShard(index, id, splits, reload);
    const key = shard?.ids?.[id];
    const hasWeather = Array.isArray(shard?.weather) && shard.weather.includes(id);
    if (key === undefined) {
      // The fire can be newer than the last publication.
      if (last) throw new Error("Not in the last publication");
      return { pointer, fire: null };
    }
    if (!hash.test(key)) throw new Error("Invalid event object");
    const path = `v/${key}/events/${id}/`;
    const summary = read<EventSummary | Tombstone>(path + "summary.json");
    const weather = hasWeather ? read<Weather>(path + "weather.json", true) : undefined;
    void weather?.catch(() => {}); // The panel handles weather separately once the summary has loaded.
    const event = await summary;
    if (!event || event.id !== id || event.schema_version !== 1) throw new Error("Invalid event summary");
    if (event.kind === "event") {
      if (event.dossier?.version !== 1) delete event.dossier;
      const reportPath = groundReportsEnabled ? shard?.ground_reports?.[id] : undefined;
      const validReport = typeof reportPath === "string" && objectFilename(reportPath) === "ground-reports.json";
      const reports = validReport ? readGroundReports(reportPath, id).catch(() => []) : undefined;
      const reportsUrl = validReport ? new URL(reportPath, base).href : undefined;
      return { pointer, fire: { event, path, weather, reports, reportsUrl, objectUrl: new URL(path, base).href, asOf: asOf ?? updatedAt } };
    }
    if (event.kind !== "merged" || !validId(event.survivor)) throw new Error("Invalid merge record");
    id = event.survivor;
  }
  throw new Error("Invalid event lineage");
}

export async function findEvent(id: string, reload = false) {
  return (await newestOrLast("fire", pointer.href, last => findIn(id, reload, last))).found.fire;
}

async function findIn(id: string, reload: boolean, last?: Pointer) {
  try {
    return await resolve(id, reload, last);
  } catch (error) {
    if (reload || last || !(error instanceof ImmutableObjectUnavailable)) throw error;
    // A cached pointer may outlive its origin objects. Restart with a fresh
    // pointer and keep the new generation pinned throughout the lookup.
    return resolve(id, true);
  }
}

export function readWeather(path: string, detail?: Detail, advertised = false) {
  return advertised || detail?.weather_file === "weather.json" ? read<Weather>(path + "weather.json", true) : null;
}

export function readLegacyOutline(path: string, event: EventSummary) {
  return event.footprint?.file === "outline.geojson" ? read<Outline>(path + "outline.geojson", true) : null;
}
