import { addProtocol } from "maplibre-gl";
import type { Protocol } from "pmtiles";

let protocol: Protocol | undefined;

export async function openTileArchive(url: string) {
  const { PMTiles, Protocol } = await import("pmtiles");
  if (!protocol) {
    const handler = new Protocol();
    const transparentTile = Uint8Array.from(atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII="),
    byte => byte.charCodeAt(0));
    addProtocol("pmtiles", async (request, abort) => {
      const response = await handler.tile(request, abort);
      // Vector tiles use an empty byte array for sparse requests.
      return response.data === null ? { data: transparentTile } : response;
    });
    protocol = handler;
  }
  const archive = new PMTiles(url);
  const header = await archive.getHeader();
  protocol.add(archive);
  return header;
}
