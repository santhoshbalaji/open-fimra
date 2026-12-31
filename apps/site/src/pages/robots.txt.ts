import type { APIRoute } from "astro";
import { asset } from "../lib/paths";
import { absoluteUrl } from "../lib/seo";

export const GET: APIRoute = ({ site }) => new Response(
  `User-agent: *\nAllow: /\nDisallow: ${asset("fire-panel/")}\nSitemap: ${absoluteUrl(asset("sitemap.xml"), site)}\n`,
  { headers: { "Content-Type": "text/plain" } },
);
