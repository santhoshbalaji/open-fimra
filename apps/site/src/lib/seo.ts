import { displayPlace, type Place } from "./portal/areas";
import { asset } from "./paths";

const publicOrigin = "https://fimra.cloud";

export const homeSearch = {
  title: "India forest fire map: satellite hotspots today | Open FIMRA",
  description: "See possible fires on India’s satellite map. Explore hotspots in forest or tree cover from the last 24 hours, the last 7 days or this season.",
};
export const statesSearch = {
  title: "Forest fire hotspots by state in India",
  description: "Compare satellite hotspots in forest or tree cover across India’s states and union territories. Open a state or district to see its possible fires.",
};
export const seasonSearch = {
  title: "India’s forest fire season: satellite hotspots",
  description: "See satellite hotspots in forest or tree cover across India this season and compare the same days last season. Hotspots show possible fires.",
};
export const firesSearch = {
  title: "Possible forest fires in India: satellite sightings",
  description: "Explore possible fires seen by satellite in India’s forest or tree cover. Browse sightings by state, district and time.",
};

export function placeSearch(state: Place, district?: Place) {
  const stateName = displayPlace(state.name);
  const location = district ? `${displayPlace(district.name)}, ${stateName}` : stateName;
  const base = `${location} forest fire map`;
  const titles = [`${base}: satellite hotspots today`, `${base}: hotspots today`, base];
  return {
    title: titles.find(title => title.length <= 70) ?? base,
    description: `See possible fires in ${location}. Check satellite hotspots in forest or tree cover, this season’s count and the same days last season.`,
  };
}

export const absoluteUrl = (path: string, site?: URL) => new URL(path, site ?? publicOrigin).href;

export function canonicalUrl(pathname: string, site?: URL) {
  const url = new URL(pathname, site ?? publicOrigin);
  if (!url.pathname.endsWith("/") && !url.pathname.endsWith(".html")) url.pathname += "/";
  url.search = "";
  url.hash = "";
  return url.href;
}

export const shareImage = (site?: URL) => absoluteUrl(asset("media/share.png"), site);
export const siteIdentity = (site?: URL) => {
  const url = absoluteUrl(asset(""), site);
  return { url, organization: url + "#organization", website: url + "#website" };
};

export function safeJson(value: unknown) {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}
