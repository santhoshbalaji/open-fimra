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

export const isFireId = (query: string) => /^IN-\d{4}-[A-Z]{2,3}-\d{4,}$/i.test(query);
