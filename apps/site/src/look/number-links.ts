import { pageHref } from "../lib/pages";

type Window = { park?: string; window?: string; large?: boolean; state?: string; district?: string; find?: string; season?: number };

export function mapHref({ window, large, state, district, find, season, park }: Window = {}) {
  const query = new URLSearchParams({
    ...(park && { park }), ...(large && { large: "1" }), ...(window && window !== "24h" && { window }),
    ...(large && find && { find }), ...(large && season && { season: String(season) }),
  });
  return pageHref("map") + (query.size ? "?" + query : "") + (state ? "#place=" + (district ? `${state}-${district}` : state) : "");
}

export function numbersHref(path: string, { window, large, state, district, find, season }: Window = {}) {
  const query = new URLSearchParams({
    ...(large && { large: "1" }), ...(state && { state }), ...(district && { district }),
    ...(find && { find }), ...(season && { season: String(season) }),
  });
  return path + (query.size ? (path.includes("?") ? "&" : "?") + query : "") + (window && window !== "24h" ? "#" + window : "");
}
