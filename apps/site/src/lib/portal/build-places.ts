import {
  districtIndexMinimum, nationalFacts, periodFacts, placeSeasonFacts, seasonHistory, statePeriodCount,
  allDistrictRanks, validateStates, districtRanks, type DistrictCounts, type StateCounts,
} from "../../look/facts";
import { times } from "../../look/times";
import { areaPath, collect, openAreas, type Place } from "./areas";
import { buildPublication } from "./build-publication";
import { dailySeries } from "./charts";

export interface PlaceRoute {
  state: Place;
  district?: Place;
  path: string;
  facts: {
    asOf: string;
    publication: string;
    recent: ReturnType<typeof periodFacts>;
    season: ReturnType<typeof periodFacts>;
    days: ReturnType<typeof dailySeries>;
    history: Awaited<ReturnType<typeof placeSeasonFacts>>;
    districts?: Place[];
    otherDistricts?: Place[];
    districtCounts?: DistrictCounts;
    recentRanks: ReturnType<typeof districtRanks>;
    seasonRanks: ReturnType<typeof districtRanks>;
  };
  noindex: boolean;
}

// The limit in build-publication.ts decides how many requests run at once.
const buildWidth = 40;

let publicationFacts: Promise<Awaited<ReturnType<typeof readNational>>> | undefined;
let registry: Promise<PlaceRoute[]> | undefined;

export function buildNational(site?: URL) {
  const pinned = buildPublication(site);
  if (!pinned) return undefined;
  return publicationFacts ??= readNational(pinned);
}

async function readNational(pinned: NonNullable<ReturnType<typeof buildPublication>>) {
  try {
    const version = await pinned;
    const areas = await openAreas(version);
    if (!areas.index.states.length) throw new Error("The place registry is empty");
    const [seasons, india, rawStates] = await Promise.all([areas.seasons(), areas.india(), version.stateDirectory<StateCounts>()]);
    const counts = validateStates(rawStates, areas);
    for (const [, ...values] of counts.rows) {
      for (const { period } of times) statePeriodCount(counts, period, values);
    }
    const history = seasonHistory(areas, seasons);
    return { areas, counts, india, history, facts: nationalFacts(areas, india, history.current) };
  } catch (cause) {
    throw new Error("Could not load national figures for the pinned publication", { cause });
  }
}

export function placeRoutes(site?: URL) {
  return registry ??= readRegistry(site);
}

async function readRegistry(site?: URL): Promise<PlaceRoute[]> {
  const built = await buildNational(site);
  if (!built) return [];
  const { areas, history } = built;
  if (!history.past.length) throw new Error("No complete published season for district indexing");

  const states = await collect(areas.index.states, async state => {
    const districts = await areas.districts(state);
    if (!Array.isArray(districts)) throw new Error("Missing district directory");
    return { state, districts };
  }, buildWidth);
  const places = states.flatMap(({ state, districts }) => [
    { state, place: state, districts }, ...districts.map(place => ({ state, place, districts: undefined })),
  ]);
  const counts = new Map<string, DistrictCounts[string]>();
  const routes: PlaceRoute[] = await collect(places, async ({ state, place, districts }) => {
    const path = areaPath(place);
    const district = place !== state ? place : undefined;
    if (!path || (district && !path.startsWith(areaPath(state) + "/"))) throw new Error("Invalid place route");
    try {
      const [summary, past] = await Promise.all([areas.summary(place), placeSeasonFacts(areas, place, history)]);
      if (summary.place.lgd_code !== place.lgd_code) throw new Error("Summary is for another place");
      const periods = Object.fromEntries(times.map(({ period }) => [period, periodFacts(summary, period).tree])) as DistrictCounts[string];
      if (district) counts.set(path, periods);
      const noindex = !!district && past.lastCompleteCount! < districtIndexMinimum;
      return {
        state, district, path, noindex,
        facts: {
          asOf: areas.index.as_of, publication: areas.version.snapshot.version, history: past, districts, days: dailySeries(summary, areas),
          recent: periodFacts(summary, "last_24h"), season: periodFacts(summary, "season_to_date"),
          recentRanks: districtRanks(summary, "last_24h", districts ?? []),
          seasonRanks: districtRanks(summary, "season_to_date", districts ?? []),
        },
      };
    } catch (cause) {
      throw new Error(`Could not build facts for ${path}`, { cause });
    }
  }, buildWidth);
  const seasonLeaders = new Map<string, Place[]>();
  for (const { state, facts } of routes) {
    if (facts.districts) {
      facts.districtCounts = Object.fromEntries(facts.districts.map(district => [district.lgd_code, counts.get(areaPath(district)!)!]));
      const ranked = allDistrictRanks([], facts.districts, facts.districtCounts, "season_to_date");
      seasonLeaders.set(state.lgd_code, ranked.filter(({ count }) => count > 0).slice(0, 9).map(({ place }) => place));
    }
  }
  for (const { state, district, facts } of routes) {
    if (district) facts.otherDistricts = seasonLeaders.get(state.lgd_code)!
      .filter(place => place.lgd_code !== district.lgd_code).slice(0, 8);
  }
  return routes;
}
