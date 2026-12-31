import { monthDays, monthName, type MonthNumbers, type Months } from "../lib/fire-map/months";
import { formatCount, formatMeasurement } from "../lib/numbers";
import { firePageHref } from "../lib/pages";
import { displayPlace, type Areas } from "../lib/portal/areas";
import { setLink } from "../lib/portal/dom";
import { shortTime } from "../lib/timestamps";
import type { ListedFire } from "./fire-list";
import { seenWords } from "./passes-time";
import { drawBig, dayNumbers, drawDays, peakDay, type PlaceRow } from "./draw";
import { monthWords } from "./month";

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
  const { href, bytes } = await months.countsFile(key);
  const file = setLink(part<HTMLAnchorElement | HTMLTemplateElement>("month-file"), href);
  file.textContent = `Counts for each day and district (CSV, ${formatMeasurement(bytes / 1000)} KB)`;
}

type Named = Omit<ListedFire, "at" | "large">;
/** Name the districts of a few fires. A fire can lie where the boundaries name no district.
 * In the list of one district the time tells the fires apart. */
export async function fireRows<T extends Named>(areas: Areas, fires: readonly T[], within: "india" | "state" | "district" = "state",
  when = (fire: T) => seenWords(fire, shortTime(new Date(fire.last))),
  window?: string): Promise<PlaceRow[]> {
  return Promise.all(fires.map(async fire => {
    const last = when(fire), link = { href: firePageHref(fire.id, { ...fire, window }), count: fire.hotspots };
    if (within === "district") return { ...link, label: last, detail: `First seen ${shortTime(new Date(fire.first))}` };
    const state = areas.index.states.find(item => item.lgd_code === fire.state), stateName = state?.name ?? fire.stateName;
    const district = fire.districtName ?? (state && fire.district && (await areas.districts(state).catch(() => [])).find(item => item.lgd_code === fire.district)?.name);
    return { ...link, label: district ? displayPlace(district) : "District not known",
      detail: `${within === "india" ? `${stateName ? displayPlace(stateName) : "State not known"} · ` : ""}${last}` };
  }));
}
