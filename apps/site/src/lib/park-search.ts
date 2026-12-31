import { openParks } from "./fire-map/parks";
import type { Areas } from "./portal/areas";
import { matchesName } from "./portal/names";
import { parkDetail, parkHref, prepareParkLinks } from "../look/park-words";
import type { PlaceSearchResult } from "./place-search";

export async function searchParks(areas: Areas, query: string) {
  const catalogue = await openParks(areas.version).catch(() => null);
  if (!catalogue?.parks.length) return undefined;
  await prepareParkLinks();
  return catalogue.parks
    .filter(park => [park.name, ...park.aliases].some(name => matchesName(query, name)))
    .sort((a, b) => a.name.localeCompare(b.name, "en-IN"))
    .map((park): PlaceSearchResult => ({ label: park.name, detail: parkDetail(park, areas.index.states), href: parkHref(park.slug),
      group: "Parks and tiger reserves", map: { park: park.slug } }));
}
