import type { OfficialAlert } from "../lib/fire-map/publication";
import { formatCount } from "../lib/numbers";
import { pageHref } from "../lib/pages";
import { displayPlace, type Place } from "../lib/portal/areas";
import { element, link } from "../lib/portal/dom";
import { timeLabel } from "../lib/timestamps";

const agencies: Record<string, string> = { FSI: "Forest Survey of India (FSI)", NDMA: "National Disaster Management Authority (NDMA)" };
export const agency = (item: OfficialAlert) => agencies[item.sender]
  ?? item.sender.replace(/-SDMA$/, " State Disaster Management Authority (SDMA)").replaceAll("-", " ");
export const inForce = (item: OfficialAlert) => Date.parse(item.expires) > Date.now();

/** An alert for whole states also covers their districts. One that names districts covers only those. */
export function alertsFor(items: readonly OfficialAlert[], place: Place) {
  return items.filter(item => inForce(item) && (place.state_lgd_code
    ? item.districts.length ? item.districts.includes(place.lgd_code) : item.states.includes(place.state_lgd_code)
    : item.states.includes(place.lgd_code)));
}

const list = new Intl.ListFormat("en-IN");
/** Say what the shapes of an alert cover. The agency itself names only the state. */
export function coverage(item: OfficialAlert, places: readonly Place[]) {
  if (!item.shapes) return "";
  const names = item.districts.flatMap(code => places.filter(place => place.lgd_code === code).map(place => displayPlace(place.name)));
  const where = names.length > 3 ? ` in ${names.length} districts` : names.length ? ` in ${list.format(names)}` : "";
  return `${formatCount(item.shapes)} marked ${item.shapes === 1 ? "area" : "areas"}${where}`;
}

/** The agency's own words, unchanged. */
export function quoteOf(item: OfficialAlert) {
  const quote = element("blockquote");
  quote.cite = item.url;
  quote.append(...[item.headline, item.instruction].filter(Boolean).map(text => element("p", text)));
  return quote;
}

/** Quote each official alert in the agency's own words. */
export function showOfficial(section: HTMLElement, items: readonly OfficialAlert[], districts: readonly Place[]) {
  section.hidden = !items.length;
  section.querySelector("[data-official-rows]")!.replaceChildren(...items.map(item => {
    const row = element("article");
    const facts = element("p", `Issued by ${agency(item)} on ${timeLabel(item.sent)}. In force until ${timeLabel(item.expires)}. Area: ${item.area}. `, "sub");
    const covers = coverage(item, districts);
    if (covers) facts.append(`On the map: ${covers}. `);
    const source = link("Read the official alert", item.url);
    source.className = "more";
    const links = element("div", "", "links");
    if (covers) {
      const map = link("See it on the map", `${pageHref("map")}?alert=${item.id}`);
      map.className = "more";
      links.append(map);
    }
    links.append(source);
    row.append(quoteOf(item), facts, links);
    return row;
  }));
}

/** Point to the newest alert in force in each place. */
export function officialLine(line: HTMLElement, items: readonly OfficialAlert[], states: readonly Place[], place: Place | undefined,
  choose: (item: OfficialAlert) => void) {
  const places = place ? alertsFor(items, place).length ? [place] : []
    : states.filter(state => alertsFor(items, state).length);
  line.hidden = !places.length;
  line.replaceChildren(...(place ? [] : [element("span", "Official pre-fire alerts"), element("br")]), ...places.map(found => {
    const target = element("button", place ? "Official pre-fire alert in force. Read it" : displayPlace(found.name), "more");
    target.type = "button";
    target.addEventListener("click", () => choose(alertsFor(items, found)[0]));
    return target;
  }));
}
