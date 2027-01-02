import type { PMTiles } from "pmtiles";
import type { IndiaMap } from "../../lib/fire-map/publication";
import type { IndiaFiles, ReadTile } from "../../../../../packages/india-map/tiles";

/** The data host refuses an address that asks too often, for about ten seconds. Many people can share one address. */
const waits = [1_500, 11_000];
/** A part that hangs is asked for again, like one that is refused. */
const partLimit = 25_000;

function archive(address: () => Promise<string>): ReadTile {
  let archive: Promise<PMTiles> | undefined;
  const open = () => archive ??= Promise.all([address(), import("pmtiles")]).then(([url, { FetchSource, PMTiles }]) => {
    const file = new FetchSource(url);
    const read = (offset: number, length: number, signal?: AbortSignal, etag?: string) =>
      file.getBytes(offset, length, signal ?? AbortSignal.timeout(partLimit), etag);
    return new PMTiles({
      getKey: () => url,
      async getBytes(...range) {
        for (const wait of waits) {
          try { return await read(...range); } catch { await new Promise(resolve => setTimeout(resolve, wait)); }
        }
        return read(...range);
      },
    });
  }).catch(error => {
    archive = undefined;
    throw error;
  });
  return async (z, x, y) => (await (await open()).getZxy(z, x, y))?.data;
}

/** The public site reads its picture map straight from the data host. */
export const publicFiles = (files: () => Promise<IndiaMap>): IndiaFiles => ({
  base: archive(async () => (await files()).base),
  canopy: archive(async () => (await files()).canopy),
  places: archive(async () => (await files()).places),
});
