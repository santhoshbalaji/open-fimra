import type { Place } from "./areas";

/** The code of a state, or of a state and a district. 36 districts have the same code as another state. */
export const placeKey = ({ lgd_code, state_lgd_code }: Pick<Place, "lgd_code" | "state_lgd_code">) =>
  state_lgd_code ? `${state_lgd_code}-${lgd_code}` : lgd_code;
const key = "[1-9]\\d{0,9}(-[1-9]\\d{0,9})?";
export const isPlaceKey = (value: unknown): value is string => typeof value === "string" && new RegExp(`^${key}$`).test(value);
export const isPlaceList = (value: string) => new RegExp(`^${key}(,${key}){0,19}$`).test(value);

interface Registry {
  index: { states: Place[] };
  districts(state: Place): Promise<Place[]>;
  shard(prefix: string): Promise<Place[]>;
}
/** Find a place by its key. Older links have one code, which can be a state or a district. */
export async function placeByCode(areas: Registry, wanted: string): Promise<Place | undefined> {
  const [code, district] = wanted.split("-");
  const state = areas.index.states.find(item => item.lgd_code === code);
  if (!district) return state ?? (await areas.shard(code.slice(0, 2))).find(item => item.lgd_code === code);
  const found = state && (await areas.districts(state)).find(item => item.lgd_code === district);
  return found && { ...found, state_lgd_code: state.lgd_code, state_name: state.name };
}

export const parkSlug = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
export const parkSaveKey = (slug: string) => `park:${slug}`;
export const savedParkSlug = (key: string) => key.startsWith("park:") && parkSlug(key.slice(5)) ? key.slice(5) : undefined;
