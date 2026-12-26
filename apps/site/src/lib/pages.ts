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
export const pageHref = (page: Page) => asset(pages[page].path);
/** A large fire of a past season can have no page. Its month and state then lead to its facts. */
export const firePageHref = (id: string, { month, state }: { month?: string; state?: string } = {}) =>
  pageHref("dossier") + "?" + new URLSearchParams({ id, ...(month && { month, state: state ?? "none" }) });
export const firePageTitle = (district: string | null) => district ? `Fire in ${district} district` : "Fire";
export const primaryPages = ["home", "map", "places", "season", "data", "methods"] as const;
