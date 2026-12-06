import { pageHref } from "./pages";

export interface PlaceSearchResult {
  label: string;
  detail: string;
  href: string;
}

/** An adapter can read published static files and returns base-aware site links. */
export interface PlaceSearchIndex {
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

export function publishedPlaceIndex(endpoint: string): PlaceSearchIndex {
  if (!endpoint) return fallbackPlaceIndex;
  return {
    async search(query) {
      try {
        const { areaPath, pageAreas, placeHref, preparePlaceLinks, words } = await import("./portal/areas");
        const terms = words(query);
        const first = terms.find(term => term.length >= 2 || /^\d$/.test(term));
        if (!first) return fallbackPlaceIndex.search(query);
        const index = await pageAreas(endpoint);
        const places = await index.shard(first.slice(0, 2));
        const matches = places.filter(place => areaPath(place) && terms.every(term =>
          /^\d+$/.test(term) ? place.lgd_code.startsWith(term) : words(place.name).some(word => word.startsWith(term))));
        await preparePlaceLinks();
        return matches.sort((a, b) =>
          Number(b.lgd_code === query) - Number(a.lgd_code === query) ||
          Number(Boolean(a.state_lgd_code)) - Number(Boolean(b.state_lgd_code)) ||
          a.name.localeCompare(b.name, "en-IN")).slice(0, 15).map(place => ({
          label: place.name,
          detail: place.state_name ? `${place.state_name} · LGD ${place.lgd_code}` : `State or union territory · LGD ${place.lgd_code}`,
          href: placeHref(place),
        }));
      } catch {
        return fallbackPlaceIndex.search(query);
      }
    },
  };
}

export const isFireId = (query: string) => /^IN-/i.test(query);

export async function searchFireId(query: string): Promise<PlaceSearchResult[]> {
  const id = query.toUpperCase();
  if (id.length !== 34) return [];
  const { publishedFireId, validId } = await import("./dossier/data");
  if (!validId(id) || !await publishedFireId(id)) return [];
  return [{ label: id, detail: "Fire page", href: pageHref("dossier") + "?" + new URLSearchParams({ id }) }];
}
