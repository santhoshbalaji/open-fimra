import type { APIRoute } from "astro";
import { buildParkIndex } from "../../lib/portal/build-parks";

export const GET: APIRoute = async ({ site }) => {
  const catalogue = await buildParkIndex(site);
  return Response.json(catalogue?.parks.map(({ slug }) => slug) ?? []);
};
