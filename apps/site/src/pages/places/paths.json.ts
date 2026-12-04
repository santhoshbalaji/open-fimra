import type { APIRoute } from "astro";
import { placeRoutes } from "../../lib/portal/build-places";

export const GET: APIRoute = async ({ site }) => new Response(
  JSON.stringify((await placeRoutes(site)).map(({ path }) => path)),
  { headers: { "Content-Type": "application/json" } },
);
