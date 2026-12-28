import { publication } from "../fire-map/config";
import { openPublication, type IndiaMap } from "../fire-map/publication";

let list: Promise<IndiaMap | undefined> | undefined;

/**
 * The list of picture files for the map, as it was when the site was built. A first visit can then draw the
 * borders while the data host is slow. Without it the page asks for the list as before.
 */
export function builtMapFiles(site?: URL) {
  return list ??= read(site).catch(() => {
    console.warn("The list of map pictures did not load at build time. The page will ask for it.");
    return undefined;
  });
}

async function read(site?: URL) {
  if (!publication || !URL.canParse(publication)) return undefined;
  return openPublication(publication, site?.href ?? publication, (url, init) =>
    fetch(url, { ...init, headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20_000) })).indiaMapList();
}
