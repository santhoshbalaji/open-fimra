import { monthDays, monthName, type MonthFire, type MonthNumbers, type Months } from "../lib/fire-map/months";
import { formatCount, formatMeasurement } from "../lib/numbers";
import { firePageHref, pageHref } from "../lib/pages";
import { placeKey } from "../lib/portal/place-key";
import { displayPlace, placeHref, type Areas, type Place } from "../lib/portal/areas";
import { shortTime } from "../lib/timestamps";
import type { ListedFire } from "./fire-list";
import { seenWords } from "./passes-time";
import { drawBig, dayNumbers, drawDays, fillPlaces, peakDay, steps, type PlaceRow } from "./draw";
import { marksPicture } from "./marks-picture";
import { monthHref, monthWords } from "./month";
import { linkTable } from "./rows";

type Part = <T extends HTMLElement = HTMLElement>(name: string) => T;
export const dayOf = (date: string) => `${Number(date.slice(8))} ${monthName(date.slice(0, 7)).slice(0, 3)}`;
export const firesAtOnce = 6;

/** Write the numbers of a month that every page shows. */
export async function fillMonth(part: Part, months: Months, key: string, { summary, hotspots, otherLand, days }: MonthNumbers) {
  const running = Boolean(summary.until), words = monthWords(months, key);
  drawBig(part("month-count"), formatCount(hotspots));
  part("month-unit").textContent = `${hotspots === 1 ? "hotspot" : "hotspots"} in forest or tree cover`;
  part("month-zero").hidden = hotspots > 0;
  part("month-other").textContent = `Hotspots on other land: ${formatCount(otherLand)}. We count these as a total only, so they are not on the map.`;
  const rows = monthDays({ first_day: summary.first_day, days });
  drawDays(part("month-days"), rows, undefined, `in ${words}`)({ days: Infinity });
  peakDay(part("month-peak"), rows);
  dayNumbers(part("month-numbers"), rows, undefined, undefined, running);
  part("month-first").textContent = dayOf(summary.first_day);
  part("month-last").textContent = running ? "Today so far" : dayOf(summary.last_day);
  const file = part<HTMLAnchorElement>("month-file"), { href, bytes } = await months.countsFile(key);
  file.href = href;
  file.textContent = `Counts for each day and district (CSV, ${formatMeasurement(bytes / 1000)} KB)`;
}

type Named = Omit<ListedFire, "at" | "large">;
/** Name the districts of a few fires. A fire can lie where the boundaries name no district.
 * In the list of one district the time tells the fires apart. */
export async function fireRows(areas: Areas, fires: readonly Named[], within: "india" | "state" | "district" = "state",
  when = (fire: Named) => seenWords(fire, shortTime(new Date(fire.last)))): Promise<PlaceRow[]> {
  return Promise.all(fires.map(async fire => {
    const last = when(fire), link = { href: firePageHref(fire.id, fire), count: fire.hotspots };
    if (within === "district") return { ...link, label: last, detail: `First seen ${shortTime(new Date(fire.first))}` };
    const state = areas.index.states.find(item => item.lgd_code === fire.state), stateName = state?.name ?? fire.stateName;
    const district = fire.districtName ?? (state && fire.district && (await areas.districts(state)).find(item => item.lgd_code === fire.district)?.name);
    return { ...link, label: district ? displayPlace(district) : "District not known",
      detail: `${within === "india" ? `${stateName ? displayPlace(stateName) : "State not known"} · ` : ""}${last}` };
  }));
}

/** A past month of India, a state or a district, on a page of its own numbers and lists. */
export function monthView(root: HTMLElement, { areas, months, place, picture }: {
  areas: Areas;
  months: Months;
  place?: Place;
  picture: Parameters<typeof marksPicture>[2];
}) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const district = Boolean(place?.state_lgd_code), body = part("month-body"), line = part("month-state"), again = part("month-retry");
  const wide = matchMedia("(width >= 960px)");
  let drawPicture: ReturnType<typeof marksPicture> | undefined;
  let key = "", turn = 0, all = false;
  const fires = steps<PlaceRow | MonthFire>(part("month-fires"), firesAtOnce, async rows => {
    const current = turn, named = await fireRows(areas, rows as MonthFire[], district ? "district" : "state").catch(() => []);
    if (current === turn) fillPlaces(part("month-fire-rows"), named, false);
  });

  function showPicture() {
    if (!wide.matches && root.querySelector(".on-wide [data-month-picture]")) return;
    drawPicture ??= marksPicture(part("month-picture"), areas, picture);
    drawPicture.month(months, key, monthWords(months, key), part<HTMLAnchorElement>("month-map").href);
  }
  wide.addEventListener("change", () => { if (!root.hidden) showPicture(); });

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
        rows.slice(0, all ? undefined : firesAtOnce).map(({ item, hotspots, largeFires }) => ({ label: displayPlace(item.name), href: `${placeHref(item)}#${key}`,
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
    map.href = monthHref("map", key) + (place ? `#place=${placeKey(place)}` : "");
    part<HTMLAnchorElement>("month-data").href = monthHref("data", key);
    try {
      const numbers = await months.numbers(key, place);
      if (current !== turn) return;
      await Promise.all([fillMonth(part, months, key, numbers), showPlaces(numbers)]);
      if (current !== turn) return;
      const large = part<HTMLAnchorElement>("month-large"), section = part("month-fires");
      section.hidden = !place;
      large.hidden = Boolean(place) || !numbers.largeFires;
      large.href = largeHref(key);
      large.textContent = `See the ${formatCount(numbers.largeFires)} large possible fires last seen in ${monthName(key)}`;
      part("month-fires-note").textContent = numbers.fires.length
        ? `${formatCount(numbers.fires.length)} last seen in ${monthWords(months, key)}, the biggest first. The number is all hotspots of that fire.${numbers.summary.until ? "" : " Past months list large fires only."}`
        : `None last seen in ${monthWords(months, key)}. A low number never means there was no fire.`;
      fires(numbers.fires);
      body.hidden = false;
      line.hidden = true;
      showPicture();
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

export const largeHref = (key: string, state?: string, district?: string) => {
  const query = new URLSearchParams({ window: key, ...(state && { state }), ...(district && { district }) });
  return `${pageHref("largeFires")}?${query}`;
};
