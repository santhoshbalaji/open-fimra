import { openParks } from "../lib/fire-map/parks";
import type { Areas, Place } from "../lib/portal/areas";
import { link } from "../lib/portal/dom";
import { mapHref } from "./number-links";
import { parkHref, parksHref, parksIn, prepareParkLinks } from "./park-words";

export async function showParksHere(host: HTMLElement, areas: Areas, place: Place, window: string, current: () => boolean, onMap = false) {
  const catalogue = await openParks(areas.version).catch(() => null);
  const parks = parksIn(catalogue?.parks ?? [], place);
  if (!onMap && parks.length) await prepareParkLinks();
  if (!current()) return;
  host.hidden = !parks.length;
  if (!parks.length) return;
  const links = parks.slice(0, 5).flatMap(({ slug, name }, i) => {
    const anchor = link(name, onMap ? mapHref({ park: slug, window }) : parkHref(slug, window));
    return i ? [", ", anchor] : [anchor];
  });
  host.replaceChildren("Parks here: ", ...links, ...parks.length > 5 ? [" · ", link("All parks", parksHref(window))] : []);
}
