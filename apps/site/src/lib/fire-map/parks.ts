import type { MultiPolygon, Polygon } from "geojson";
export { parkSlug } from "../portal/place-key.ts";
import { parkSlug } from "../portal/place-key.ts";
import { archiveSeasonYear, pastSeasons, seasonMonths } from "./archive-seasons.ts";
import { seasonLabel } from "../portal/charts.ts";
import { isMonth } from "./months.ts";
import type { PublishedVersion } from "./publication";

export interface Park {
  slug: string;
  name: string;
  aliases: string[];
  kind: string;
  states: string[];
  districts: string[];
  middle: [number, number];
  bounds: [number, number, number, number];
  area_km2: number;
  file: string;
}
export interface ParkIndex {
  schema_version: number;
  as_of: string;
  columns: string[];
  current_season: number;
  month_coverage: Record<string, string | null>;
  parks: Park[];
}
type Counts = (number | null)[];
export interface ParkNumbers {
  last_24h: Counts | null;
  last_7d: Counts | null;
  season_to_date: Counts | null;
  seasons: Record<string, Counts>;
  months: Record<string, Counts>;
}
interface ParkFile extends ParkNumbers {
  schema_version: number;
  slug: string;
  counted_area: Polygon | MultiPolygon;
}

export function parkArchive(index: ParkIndex) {
  const rows = Object.keys(index.month_coverage).filter(isMonth).sort().reverse()
    .map(month => ({ month, until: index.month_coverage[month] }));
  return {
    months: { rows, has: (key: string) => Object.hasOwn(index.month_coverage, key) },
    seasons: pastSeasons(rows, index.current_season),
  };
}

export function parkSeasonWords(index: ParkIndex, year: number) {
  const note = year === index.current_season ? " so far" : year === 2023 ? " · part season from February 2024"
    : seasonMonths(year).some(key => !Object.hasOwn(index.month_coverage, key)) ? " · some months unavailable" : "";
  return seasonLabel(year) + note;
}
export function parkCounts(index: ParkIndex, numbers: ParkNumbers | undefined, window: string) {
  const year = archiveSeasonYear(window);
  const values = window === "24h" ? numbers?.last_24h : window === "7d" ? numbers?.last_7d
    : window === "season" || year === index.current_season ? numbers?.season_to_date
    : year ? numbers?.seasons[year] : Object.hasOwn(index.month_coverage, window) ? numbers?.months[window] : undefined;
  const count = (name: string) => {
    const value = values?.[index.columns.indexOf(name)];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  return [count("inside"), count("near_10km"), count("other_land_estimate")] as const;
}

const opened = new WeakMap<PublishedVersion, Promise<Parks | null>>();
type Parks = Awaited<ReturnType<typeof readParks>>;
export type ParkCatalogue = Parks;
async function readParks(version: PublishedVersion, path: string) {
  const index = await version.object<ParkIndex>(path, "parks/index.json").read();
  if (index.schema_version !== 1 || !Array.isArray(index.parks) || !Array.isArray(index.columns)
    || !index.columns.includes("inside") || !index.columns.includes("near_10km")
    || !index.month_coverage || !Number.isInteger(index.current_season)
    || index.current_season < 2023 || index.current_season > 2099 || !Number.isFinite(Date.parse(index.as_of))) {
    throw new Error("Unsupported park index");
  }
  const parks = index.parks.filter(park => parkSlug(park.slug) && park.file && park.name && Array.isArray(park.states)
    && Array.isArray(park.districts) && Array.isArray(park.aliases) && park.middle?.length === 2
    && park.bounds?.length === 4 && [...park.middle, ...park.bounds].every(Number.isFinite));
  const files = new Map<string, Promise<ParkFile>>();
  return {
    index, parks,
    find: (slug: string) => parks.find(item => item.slug === slug),
    read(park: Park) {
      if (!files.has(park.file)) {
        files.set(park.file, version.object<ParkFile>(park.file, park.slug + ".json").read().then(found => {
          if (found.schema_version !== 1 || found.slug !== park.slug || !found.months || !found.seasons) throw new Error("Unsupported park file");
          return found;
        }).catch(error => { files.delete(park.file); throw error; }));
      }
      return files.get(park.file)!;
    },
  };
}

export function openParks(version: PublishedVersion) {
  const path = version.snapshot.parks;
  if (!path) return Promise.resolve(null);
  if (!opened.has(version)) opened.set(version, readParks(version, path).catch(error => { opened.delete(version); throw error; }));
  return opened.get(version)!;
}
