import { isMonth, monthName } from "../lib/fire-map/months";
import { archiveSeasonYear } from "../lib/fire-map/archive-seasons";
import { parkSeasonWords, type Park, type ParkIndex } from "../lib/fire-map/parks";
import { formatCount } from "../lib/numbers";
import { pageHref } from "../lib/pages";
import { displayPlace, type Place } from "../lib/portal/areas";
import { numbersHref } from "./number-links";

export const parksTitle = "Parks and tiger reserves";
export const parkCredit = "Park areas: © OpenStreetMap contributors";
export const parkCreditHref = "https://www.openstreetmap.org/copyright";
export const parkAreaNote = "Area we count: the park and 10 km around it. Not an official border.";
export const caution = "Satellites pass a few times a day, and clouds can hide a fire. This does not mean there is no fire.";
export const parkNumber = (n: number | null) => n === null ? "–" : formatCount(n);
export const otherLandWords = (count: number | null) => count
  ? `About ${formatCount(count)} ${count === 1 ? "hotspot" : "hotspots"} on other land` : "";
let known: Set<string> | undefined;
let reading: Promise<void> | undefined;
export function prepareParkLinks() {
  return reading ??= fetch(pageHref("parks") + "paths.json").then(async response => {
    if (!response.ok) throw new Error("Park paths unavailable");
    const slugs: unknown = await response.json();
    if (Array.isArray(slugs)) known = new Set(slugs);
  }).catch(() => { reading = undefined; });
}
export const parkHref = (slug: string, window?: string, built = known?.has(slug) ?? true) => numbersHref(pageHref("parks") +
  (built ? slug + "/" : "view/?" + new URLSearchParams({ park: slug })), { window });
export const parksHref = (window?: string) => numbersHref(pageHref("parks"), { window });

export const parksIn = (parks: readonly Park[], place: Pick<Place, "lgd_code" | "state_lgd_code">) => parks
  .filter(park => place.state_lgd_code ? park.districts.includes(place.lgd_code) : park.states.includes(place.lgd_code))
  .sort((a, b) => a.name.localeCompare(b.name, "en-IN"));

export function parkDetail(park: Park, states: readonly Place[]) {
  const names = park.states.flatMap(code => {
    const state = states.find(item => item.lgd_code === code);
    return state ? [displayPlace(state.name)] : [];
  });
  const kind = park.kind === "both" ? "National park and tiger reserve" : park.kind.charAt(0).toUpperCase() + park.kind.slice(1);
  return [kind, names.join(", ")].filter(Boolean).join(" · ");
}

export function zeroParkWords(index: ParkIndex, window: string) {
  if (window === "24h") return "No hotspots seen in the last 24 hours.";
  if (window === "7d") return "No hotspots seen in the last 7 days.";
  if (window === "season") return "No hotspots seen this season so far.";
  const season = archiveSeasonYear(window);
  return `No hotspots seen in ${season ? parkSeasonWords(index, season) : isMonth(window) ? monthName(window) : "this time"}.`;
}
