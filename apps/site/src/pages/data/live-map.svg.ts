import type { APIRoute } from "astro";
import { deserialize } from "flatgeobuf/geojson";
import { cellToBoundary, latLngToCell } from "h3-js";
import { buildPublication } from "../../lib/portal/build-publication";
import { weeklyHeat } from "../../lib/heat";
import { cellPath, hexPoster } from "../../lib/hex-poster";

export const GET: APIRoute = async ({ site }) => {
  const pinned = buildPublication(site);
  if (pinned) {
    try {
      const version = await pinned;
      const counts = new Map<string, number>();
      for await (const { geometry } of deserialize(await version.weekFile())) {
        if (geometry?.type !== "Point") continue;
        const [lng, lat] = geometry.coordinates;
        const cell = latLngToCell(lat, lng, 4);
        counts.set(cell, (counts.get(cell) ?? 0) + 1);
      }
      const cells = [...counts].map(([cell, count]) => ({
        path: cellPath(cellToBoundary(cell, true).slice(0, -1)), count,
      }));
      const cutoff = new Date(version.snapshot.map_as_of).toISOString();
      return hexPoster(cells, weeklyHeat, `Seven-day Fire Map snapshot ending ${cutoff}`);
    } catch {
      console.warn("Published points unavailable for the seven-day SVG.");
    }
  }
  return hexPoster([], weeklyHeat, "Seven-day Fire Map snapshot unavailable");
};
