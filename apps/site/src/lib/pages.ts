import { newLook } from "./fire-map/config";
import { asset } from "./paths";

export const pages = {
  home: { label: "Overview", path: "" },
  map: { label: "Fire Map", path: newLook ? "" : "map/" },
  dossier: { label: "Fire dossier", path: "fires/" },
  largeFires: { label: "Large fires", path: "large-fires/" },
  places: { label: "Places", path: "places/" },
  season: { label: "Season", path: "season/" },
  briefs: { label: "Fire briefs", path: "briefs/" },
  agency: { label: "Agency edition", path: "agency/" },
  deploy: { label: "Self-hosting", path: "agency/deploy/" },
  integrate: { label: "Feed and GIS integration", path: "agency/integrate/" },
  methods: { label: "Methods", path: "methods/" },
  data: { label: "Data", path: "data/" },
  notFound: { label: "Page unavailable", path: "404.html" },
  design: { label: "Design", path: "design/" },
  privacy: { label: "Privacy notice", path: "privacy/" },
  terms: { label: "Terms of use", path: "terms/" },
} as const;

export type Page = keyof typeof pages;
export const pageHref = (page: Page) => page === "largeFires" ? largeMapHref() : asset(pages[page].path);
/** A large-fire link opens the shared Map with the same time and place. */
export function largeMapHref(window = "7d", state?: string, district?: string) {
  if (!newLook) return asset(pages.largeFires.path) + "?" + new URLSearchParams({ window, ...(state && { state }), ...(district && { district }) });
  return asset("") + "?" + new URLSearchParams({ large: "1", window }) + (state ? "#place=" + (district ? `${state}-${district}` : state) : "");
}
/** Older large-fire records may have only the facts held in their month and state. */
export function firePageHref(id: string, { month, state, district, window, large }: {
  month?: string; state?: string; district?: string; window?: string; large?: boolean;
} = {}) {
  if (!newLook) return pageHref("dossier") + "?" + new URLSearchParams({ id, ...(month && { month, state: state ?? "none" }) });
  return pageHref("home") + "?" + new URLSearchParams({
    fire: id, ...(month || window ? { window: month ?? window! } : {}), ...(large ? { large: "1" } : {}),
    ...(month && state ? { state } : {}),
  }) + (state && state !== "none" ? "#place=" + (district ? `${state}-${district}` : state) : "");
}
export const firePageTitle = (district: string | null) => district ? `Fire in ${district} district` : "Fire";
export const primaryPages = ["home", "map", "places", "season", "data", "methods"] as const;
