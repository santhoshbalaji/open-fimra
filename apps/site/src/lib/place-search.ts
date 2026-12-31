import { pageHref } from "./pages";
import type { Areas } from "./portal/areas";

export interface PlaceSearchResult {
  label: string;
  detail: string;
  href: string;
  group?: "States and territories" | "Parks and tiger reserves" | "Districts";
  map?: { park?: string; state?: string; district?: string };
}

/** An adapter can read published static files and returns base-aware site links. */
export interface PlaceSearchIndex {
  parksAvailable?: boolean;
  search(query: string): Promise<readonly PlaceSearchResult[]>;
}

export const stateNames = [
  "Andhra Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Himachal Pradesh",
  "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Punjab", "Rajasthan",
  "Tamil Nadu", "Telangana", "Uttarakhand", "Uttar Pradesh", "West Bengal",
] as const;

export const fallbackPlaceIndex: PlaceSearchIndex = {
  async search(query) {
    const term = query.toLocaleLowerCase("en-IN").trim().replace(/\s+/g, " ");
    if (!term) return [];
    return stateNames.filter(name => name.toLowerCase().includes(term)).map(label => ({
      label,
      detail: "State",
      href: pageHref("places") + "?" + new URLSearchParams({ state: label }),
    }));
  },
};

/** The states come first, then the districts, then the places with another common name. */
export async function findPlaces(index: Areas, query: string) {
  const [{ areaPath, collect, words }, { commonlyCalled, matchesName }, { placeKey }] =
    await Promise.all([import("./portal/areas"), import("./portal/names"), import("./portal/place-key")]);
  const terms = words(query).filter(term => term.length >= 2 || /^\d$/.test(term));
  if (!terms.length) return null;
  const listed = await Promise.all([...new Set(terms.map(term => term.slice(0, 2)))].map(index.shard));
  const found = new Map(listed.flat().filter(place => areaPath(place) && matchesName(query, place.name, place.lgd_code))
    .map(place => [placeKey(place), place]));
  const typed = query.trim();
  const matches = [...found.values()].sort((a, b) =>
    Number(b.lgd_code === typed) - Number(a.lgd_code === typed) ||
    Number(Boolean(a.state_lgd_code)) - Number(Boolean(b.state_lgd_code)) ||
    a.name.localeCompare(b.name, "en-IN")).map(place => ({ place, called: "" })).slice(0, 15);
  const others = (await collect(commonlyCalled(query).slice(0, 15 - matches.length), async ([code, called]) => {
    const place = (await index.shard(code.slice(0, 2))).find(item => item.state_lgd_code && item.lgd_code === code);
    return { place, called };
  })).flatMap(({ place, called }) => place && areaPath(place) && !found.has(placeKey(place)) ? [{ place, called }] : []);
  return [...matches, ...others];
}

export function publishedPlaceIndex(endpoint: string): PlaceSearchIndex {
  if (!endpoint) return fallbackPlaceIndex;
  const index: PlaceSearchIndex = {
    async search(query) {
      try {
        const { pageAreas, placeHref, preparePlaceLinks } = await import("./portal/areas");
        const areas = await pageAreas(endpoint);
        const parks = areas.version.snapshot.parks ? import("./park-search").then(({ searchParks }) => searchParks(areas, query)) : undefined;
        const [found, matches] = await Promise.all([findPlaces(areas, query), parks]);
        if (!found) return fallbackPlaceIndex.search(query);
        await preparePlaceLinks();
        index.parksAvailable = Boolean(matches);
        const groups: PlaceSearchResult[] = found.map(({ place, called }) => ({
          label: place.name,
          detail: [called && `Also called ${called}`, place.state_name || "State or union territory", `LGD ${place.lgd_code}`].filter(Boolean).join(" · "),
          href: placeHref(place),
          ...index.parksAvailable && {
            group: place.state_lgd_code ? "Districts" : "States and territories",
            map: { state: place.state_lgd_code ?? place.lgd_code, district: place.state_lgd_code ? place.lgd_code : undefined },
          },
        }));
        if (!matches) return groups;
        const states = groups.filter(result => result.group === "States and territories");
        return [...states.slice(0, matches.length ? 14 : 15), ...matches, ...groups.filter(result => result.group === "Districts")].slice(0, 15);
      } catch {
        return fallbackPlaceIndex.search(query);
      }
    },
  };
  return index;
}

export const isFireId = (query: string) => /^IN-/i.test(query);

export async function searchFireId(query: string): Promise<PlaceSearchResult[]> {
  const id = query.toUpperCase();
  if (id.length !== 34) return [];
  const { publishedFireId, validId } = await import("./dossier/data");
  if (!validId(id) || !await publishedFireId(id)) return [];
  return [{ label: id, detail: "Fire page", href: pageHref("dossier") + "?" + new URLSearchParams({ id }) }];
}
