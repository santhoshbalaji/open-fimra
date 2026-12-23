import type { APIRoute } from "astro";
import { briefsEnabled, dossierEnabled, newLook } from "../lib/fire-map/config";
import { pageHref, type Page } from "../lib/pages";
import { placeRoutes } from "../lib/portal/build-places";

const listed: Page[] = ["home", "map", "places", "season", "data", "methods", "agency", "deploy", "integrate",
  "privacy", "terms", ...(briefsEnabled ? ["briefs" as const] : []),
  ...(newLook && dossierEnabled ? ["largeFires" as const] : [])];

export const GET: APIRoute = async ({ site }) => {
  const paths = [...new Set(listed.map(pageHref)), ...(await placeRoutes(site)).map(({ path }) => `${pageHref("places")}${path}/`)];
  const urls = site ? paths.map(path => `<url><loc>${new URL(path, site).href}</loc></url>`) : [];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`, { headers: { "Content-Type": "application/xml" } });
};
