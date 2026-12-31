import type { APIRoute } from "astro";
import { briefsEnabled, dossierEnabled } from "../lib/fire-map/config";
import { guides } from "../lib/guides";
import { pageHref, type Page } from "../lib/pages";
import { buildNational, placeRoutes } from "../lib/portal/build-places";
import { buildParkIndex } from "../lib/portal/build-parks";
import { buildReports } from "../lib/portal/build-reports";
import { canonicalUrl } from "../lib/seo";

const listed: Page[] = ["home", "places", "season", "guides", "data", "methods", "agency", "deploy", "integrate",
  "privacy", "terms", ...(dossierEnabled ? ["dossier" as const] : []), ...(briefsEnabled ? ["briefs" as const] : []),
];

export const GET: APIRoute = async ({ site }) => {
  const asOf = (await buildNational(site))?.areas.index.as_of;
  const reports = await buildReports(site);
  const parks = await buildParkIndex(site);
  const paths = [
    ...listed.map(page => ({ path: pageHref(page), lastmod: page === "places" || page === "season" ? asOf : undefined })),
    ...(parks?.parks.length ? [{ path: pageHref("parks"), lastmod: parks.index.as_of },
      ...parks.parks.map(park => ({ path: pageHref("parks") + park.slug + "/", lastmod: parks.index.as_of }))] : []),
    ...guides.map(({ slug }) => ({ path: pageHref("guides") + slug + "/", lastmod: undefined })),
    { path: pageHref("reports"), lastmod: reports[0]?.asOf },
    ...reports.map(({ week, asOf }) => ({ path: pageHref("reports") + week + "/", lastmod: asOf })),
    ...(await placeRoutes(site)).filter(route => !route.noindex).map(({ path, facts }) =>
      ({ path: `${pageHref("places")}${path}/`, lastmod: facts.asOf })),
  ];
  const urls = paths.map(({ path, lastmod }) =>
    `<url><loc>${canonicalUrl(path, site)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`);
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`, { headers: { "Content-Type": "application/xml" } });
};
