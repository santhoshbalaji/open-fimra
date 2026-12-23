import { areaPath, words, type Areas } from "./areas";

/** Find a place by its page path, or by the state name used in older links. */
export async function findPlace(areas: Areas, path: string | null, legacy: string | null) {
  const [stateSlug, districtSlug, extra] = path?.split("/") ?? [];
  if (extra !== undefined) return null;
  const state = areas.index.states.find(place => stateSlug ? place.slug === stateSlug :
    legacy && words(place.name).join(" ") === words(legacy).join(" "));
  if (!state) return null;
  const place = districtSlug ? (await areas.districts(state)).find(district =>
    district.slug === districtSlug && areaPath(district) === path) : state;
  return place ? { state, place } : null;
}

/** Find a state or district by its government code. */
export async function placeByCode(areas: Areas, code: string) {
  return areas.index.states.find(state => state.lgd_code === code)
    ?? (await areas.shard(code.slice(0, 2))).find(item => item.lgd_code === code);
}
