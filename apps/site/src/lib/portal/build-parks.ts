import { openParks, type Park, type ParkNumbers } from "../fire-map/parks";
import { openAreas, collect, type Place } from "./areas";
import { buildPublication } from "./build-publication";

export interface ParkEntry {
  park: Park;
  numbers?: ParkNumbers;
}
let index: ReturnType<typeof readIndex> | undefined;
async function readIndex(version: NonNullable<ReturnType<typeof buildPublication>>) {
  return openParks(await version).catch(() => null);
}
export function buildParkIndex(site?: URL) {
  const version = buildPublication(site);
  if (!version) return undefined;
  return index ??= readIndex(version);
}

let registry: ReturnType<typeof readRegistry> | undefined;
async function readRegistry(version: NonNullable<ReturnType<typeof buildPublication>>, site?: URL) {
  const catalogue = await buildParkIndex(site);
  if (!catalogue?.parks.length) return undefined;
  const areas = await openAreas(await version);
  const states = areas.index.states;
  const groups = await collect(states.filter(state => catalogue.parks.some(park => park.states.includes(state.lgd_code))),
    async state => (await areas.districts(state).catch(() => [])).map(district => ({ ...district, state_lgd_code: state.lgd_code })));
  const districts: Place[] = groups.flat();
  const entries = await collect(catalogue.parks, async (park): Promise<ParkEntry> => {
    const numbers = await catalogue.read(park).catch(() => undefined);
    if (!numbers) return { park };
    const { last_24h, last_7d, season_to_date, months, seasons } = numbers;
    return { park, numbers: { last_24h, last_7d, season_to_date, months, seasons } };
  }, 20);
  return { index: catalogue.index, states, districts, entries };
}

export function buildParks(site?: URL) {
  const version = buildPublication(site);
  if (!version) return undefined;
  return registry ??= readRegistry(version, site);
}
