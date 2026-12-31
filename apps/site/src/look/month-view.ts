import { monthName, type MonthFire, type MonthNumbers, type Months } from "../lib/fire-map/months";
import { formatCount } from "../lib/numbers";
import { pageHref } from "../lib/pages";
import { mapHref, numbersHref } from "./number-links";
import { displayPlace, placeHref, type Areas, type Place } from "../lib/portal/areas";
import { setLink } from "../lib/portal/dom";
import { drawBig, fillPlaces, steps } from "./draw";
import { monthHref, monthWords } from "./month";
import { fillMonth, fireRows, firesAtOnce } from "./month-numbers";
import { linkTable } from "./rows";

/** A past month of India, a state or a district, on a page of its own numbers and lists. */
export function monthView(root: HTMLElement, { areas, months, place, large }: {
  areas: Areas;
  months: Months;
  place?: Place;
  large?: boolean;
}) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const district = Boolean(place?.state_lgd_code), body = part("month-body"), line = part("month-state"), again = part("month-retry");
  let key = "", turn = 0, all = false;
  const fires = steps<MonthFire>(part("month-fires"), firesAtOnce, async rows => {
    const current = turn, named = await fireRows(areas, rows, district ? "district" : "state", undefined, key).catch(() => []);
    if (current === turn) fillPlaces(part("month-fire-rows"), named, false);
  });

  async function showPlaces(numbers: MonthNumbers) {
    const list = part("month-list"), more = part("month-more"), { summary } = numbers;
    list.hidden = district;
    if (district) return;
    part("month-list-title").textContent = place ? "Districts" : "Top districts";
    const counted = new Map(numbers.districts.map(row => [row.code, row]));
    const rows = (place ? (await areas.districts(place)).map(item => ({ item, hotspots: 0, largeFires: 0, ...counted.get(item.lgd_code) }))
      : summary.top_districts.map(([item, hotspots, largeFires]) => ({ item, hotspots, largeFires })))
      .sort((a, b) => b.hotspots - a.hotspots || b.largeFires - a.largeFires || a.item.name.localeCompare(b.item.name));
    const show = () => {
      part("month-rows").replaceChildren(...rows.length ? [linkTable("Districts", ["District", "Hotspots", "Large possible fires"],
        rows.slice(0, all ? undefined : firesAtOnce).map(({ item, hotspots, largeFires }) => ({ label: displayPlace(item.name), href: numbersHref(placeHref(item), { window: key, large }),
          detail: place ? undefined : displayPlace(item.state_name ?? ""), cells: [hotspots, largeFires] })), [1, 2])]
        : [Object.assign(document.createElement("p"), { className: "note", textContent: "No hotspots in this month. A low number never means there was no fire." })]);
      more.hidden = all || rows.length <= firesAtOnce;
      more.textContent = place ? `See all ${rows.length} districts` : `See the top ${rows.length}`;
    };
    more.onclick = () => { all = true; show(); part("month-rows").querySelectorAll("a")[firesAtOnce]?.focus(); };
    show();
  }

  async function show(next: string) {
    const current = ++turn;
    key = next;
    all = false;
    again.hidden = true;
    line.textContent = "Loading the month…";
    line.hidden = !body.hidden;
    const map = part<HTMLAnchorElement>("month-map");
    map.href = mapHref({ window: key, large, state: place?.state_lgd_code ?? place?.lgd_code,
      district: district ? place?.lgd_code : undefined });
    part<HTMLAnchorElement>("month-data").href = monthHref("data", key);
    try {
      const numbers = await months.numbers(key, place);
      if (current !== turn) return;
      await Promise.all([fillMonth(part, months, key, numbers), showPlaces(numbers)]);
      if (current !== turn) return;
      const more = setLink(part<HTMLAnchorElement | HTMLTemplateElement>("month-large"),
        numbersHref(pageHref("dossier"), { window: key, large: true }));
      const section = part("month-fires");
      section.hidden = !place;
      drawBig(part("month-large-count"), formatCount(numbers.largeFires));
      more.hidden = Boolean(place) || !numbers.largeFires;
      more.textContent = `See the ${formatCount(numbers.largeFires)} large possible fires last seen in ${monthName(key)}`;
      part("month-fires-note").textContent = numbers.fires.length
        ? `${formatCount(numbers.fires.length)} last seen in ${monthWords(months, key)}, the biggest first. The number is all hotspots of that fire.${numbers.summary.until ? "" : " Past months list large fires only."}`
        : `None last seen in ${monthWords(months, key)}. A low number never means there was no fire.`;
      fires(numbers.fires);
      body.hidden = false;
      line.hidden = true;
    } catch {
      if (current !== turn) return;
      body.hidden = true;
      line.hidden = again.hidden = false;
      line.textContent = "Couldn’t load this month.";
    }
  }
  again.addEventListener("click", () => void show(key));
  return {
    show(next: string) { root.hidden = false; return show(next); },
    hide() { turn++; root.hidden = true; },
  };
}
