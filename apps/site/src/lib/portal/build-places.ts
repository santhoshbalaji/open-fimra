import { openPublication } from "../fire-map/publication";
import { publication } from "../fire-map/config";
import { areaPath, collect, openAreas, type Place } from "./areas";

export interface PlaceRoute { state: Place; district?: Place; path: string }

let registry: Promise<PlaceRoute[]> | undefined;

/** Freeze only URL and title metadata at build time. All counts stay live. */
export function placeRoutes(site?: URL) {
  return registry ??= readRegistry(site);
}

async function readRegistry(site?: URL) {
  if (!publication || (!site && !URL.canParse(publication))) return [];
  try {
    const publisher = openPublication(publication, site?.href ?? publication, (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(7_000) }));
    const areas = await openAreas(publisher.version(await publisher.latest()));
    const results = await collect(areas.index.states, async state => {
      const path = areaPath(state);
      if (!path) throw new Error("Invalid state route");
      const routes: PlaceRoute[] = [{ state, path }];
      for (const district of await areas.districts(state)) {
        const districtPath = areaPath(district);
        if (!districtPath?.startsWith(path + "/")) throw new Error("Invalid district route");
        routes.push({ state, district, path: districtPath });
      }
      return routes;
    });
    return results.flat();
  } catch {
    console.warn("Place registry unavailable at build time. The places query route will load it at runtime.");
    return [];
  }
}
