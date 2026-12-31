import { openParks } from "./fire-map/parks";
import type { Areas, Place } from "./portal/areas";
import { matchesName } from "./portal/names";
import { parkDetail, parkHref, prepareParkLinks } from "../look/park-words";
import type { PlaceSearchResult } from "./place-search";

export async function searchParks(areas: Areas, query: string) {
  const catalogue = await openParks(areas.version).catch(() => null);
  if (!catalogue?.parks.length) return undefined;
  await prepareParkLinks();
  const parks = catalogue.parks
    .filter(park => [park.name, ...park.aliases].some(name => matchesName(query, name)))
    .sort((a, b) => a.name.localeCompare(b.name, "en-IN"))
    .map((park): PlaceSearchResult => ({ label: park.name, detail: parkDetail(park, areas.index.states), href: parkHref(park.slug),
      group: "Parks and tiger reserves", map: { park: park.slug } }));
  return (places: readonly { place: Place }[], rows: readonly PlaceSearchResult[]) => {
    const states: PlaceSearchResult[] = [], districts: PlaceSearchResult[] = [];
    for (const [i, { place }] of places.entries()) {
      const district = place.state_lgd_code;
      const row: PlaceSearchResult = { ...rows[i], group: district ? "Districts" : "States and territories",
        map: { state: district ?? place.lgd_code, district: district ? place.lgd_code : undefined } };
      (district ? districts : states).push(row);
    }
    return [...states.slice(0, parks.length ? 14 : 15), ...parks, ...districts].slice(0, 15);
  };
}
