import { savedParkSlug } from "../lib/portal/place-key";
import { openParks, parkCounts, type Park, type ParkIndex, type ParkNumbers } from "../lib/fire-map/parks";
import type { PublishedVersion } from "../lib/fire-map/publication";
import { collect } from "../lib/portal/areas";
import { myPlaces } from "./my-places";
import { parkHref, parkNumber, prepareParkLinks } from "./park-words";
import type { PlaceRow } from "./draw";

interface SavedPark { park: Park; index: ParkIndex; numbers?: ParkNumbers }

export async function readSavedParks(version: PublishedVersion): Promise<SavedPark[]> {
  const slugs = myPlaces().map(savedParkSlug).filter((slug): slug is string => Boolean(slug));
  if (!slugs.length) return [];
  const [catalogue] = await Promise.all([openParks(version), prepareParkLinks()]);
  if (!catalogue) return [];
  const found = await collect(slugs, async slug => {
    const park = catalogue.find(slug);
    return park && { park, index: catalogue.index, numbers: await catalogue.read(park).catch(() => undefined) };
  });
  return found.filter(item => item !== undefined);
}

export function savedParkRows(saved: SavedPark[], window: string): PlaceRow[] {
  return saved.map(({ park, index, numbers }) => {
    const [inside, around] = parkCounts(index, numbers, window);
    return { label: park.name, href: parkHref(park.slug, window), count: inside,
      detail: `${parkNumber(inside)} inside · ${parkNumber(around)} up to 10 km around` };
  });
}
