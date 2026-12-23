import type { OfficialAlert } from "../lib/fire-map/publication";
import { displayPlace, placeHref, type Place } from "../lib/portal/areas";
import { element, link } from "../lib/portal/dom";
import { timeLabel } from "../lib/timestamps";

const agencies: Record<string, string> = { FSI: "Forest Survey of India (FSI)", NDMA: "National Disaster Management Authority (NDMA)" };
const agency = (item: OfficialAlert) => agencies[item.sender] ?? item.sender;
const inForce = (item: OfficialAlert) => Date.parse(item.expires) > Date.now();

/** An alert for whole states also covers their districts. One that names districts covers only those. */
export function alertsFor(items: readonly OfficialAlert[], place: Place) {
  return items.filter(item => inForce(item) && (place.state_lgd_code
    ? item.districts.length ? item.districts.includes(place.lgd_code) : item.states.includes(place.state_lgd_code)
    : item.states.includes(place.lgd_code)));
}

/** Quote each official alert in the agency's own words. */
export function showOfficial(section: HTMLElement, items: readonly OfficialAlert[]) {
  section.hidden = !items.length;
  section.querySelector("[data-official-rows]")!.replaceChildren(...items.map(item => {
    const row = element("article");
    const quote = element("blockquote");
    quote.cite = item.url;
    quote.append(...[item.headline, item.instruction].filter(Boolean).map(text => element("p", text)));
    const facts = element("p", `Issued by ${agency(item)} on ${timeLabel(item.sent)}. In force until ${timeLabel(item.expires)}. Area: ${item.area}. `, "sub");
    const source = link("Read the official alert", item.url);
    source.className = "more";
    row.append(quote, facts, source);
    return row;
  }));
}

/** Point from the map to the alerts in force, by place. */
export function officialLine(line: HTMLElement, items: readonly OfficialAlert[], states: readonly Place[], place?: Place | null) {
  const places = place ? alertsFor(items, place).length ? [place] : []
    : states.filter(state => alertsFor(items, state).length);
  line.hidden = !places.length;
  line.replaceChildren(place ? "" : "Official pre-fire alerts: ", ...places.flatMap((found, index) => {
    const target = link(place ? "Official pre-fire alert in force. Read it" : displayPlace(found.name), placeHref(found) + "#official");
    if (place) target.className = "more";
    else target.dataset.proseLink = "";
    return index ? [", ", target] : [target];
  }));
}
