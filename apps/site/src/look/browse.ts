import { validId } from "../lib/dossier/data";
import { formatCount } from "../lib/numbers";
import { firePageHref } from "../lib/pages";
import { displayPlace, type Areas, type Place } from "../lib/portal/areas";
import { link } from "../lib/portal/dom";
import { dayNumbers, drawDays, fillRows } from "./draw";
import type { MonthSummary } from "../lib/fire-map/months";
import { countPlaces, type Filters, type ListedFire } from "./fire-list";
import { firesAtOnce } from "./month-numbers";

/** The chosen place in words, or nothing for India. */
export const placeWords = ({ state, district }: Filters) =>
  district ? `${displayPlace(district.name)}, ${displayPlace(state!.name)}` : state ? displayPlace(state.name) : "";

/** The state, the district and the fire ID, in the form and in the address. */
export function fireFilters(form: HTMLElement, areas: Areas, change: (push: boolean) => void) {
  const part = <T extends HTMLElement>(name: string) => form.querySelector<T>(`[data-${name}]`)!;
  const state = part<HTMLSelectElement>("filter-state"), district = part<HTMLSelectElement>("filter-district");
  const find = part<HTMLInputElement>("filter-find"), elsewhere = part("elsewhere");
  const chosen: Filters = { find: "" };
  const byName = (a: Place, b: Place) => a.name.localeCompare(b.name);
  const options = (first: string, places: readonly Place[]) =>
    [new Option(first, ""), ...[...places].sort(byName).map(place => new Option(displayPlace(place.name), place.lgd_code))];
  state.replaceChildren(...options("All of India", areas.index.states));
  let turn = 0;

  /** Say if this is still the newest choice when the districts are there. */
  async function choose(stateCode?: string | null, districtCode?: string | null) {
    const current = ++turn, next = areas.index.states.find(place => place.lgd_code === stateCode);
    const districts = next ? await areas.districts(next).catch(() => []) : [];
    if (current !== turn) return false;
    const own = districts.find(place => place.lgd_code === districtCode);
    chosen.state = next;
    chosen.district = own && { ...own, state_lgd_code: next!.lgd_code };
    state.value = next?.lgd_code ?? "";
    district.replaceChildren(...options(next ? "All districts" : "Choose a state", districts));
    district.value = chosen.district?.lgd_code ?? "";
    district.disabled = !districts.length;
    return true;
  }
  const pick = async (stateCode?: string, districtCode?: string) => { if (await choose(stateCode, districtCode)) change(true); };
  state.addEventListener("change", () => void pick(state.value));
  district.addEventListener("change", () => void pick(state.value, district.value));
  find.addEventListener("input", () => { chosen.find = find.value.trim().toUpperCase(); change(false); });
  form.addEventListener("submit", event => event.preventDefault());

  return {
    chosen, pick,
    /** Take the filters from an address. */
    async read(query: URLSearchParams) {
      chosen.find = (query.get("find") ?? "").trim().toUpperCase();
      find.value = chosen.find;
      return choose(query.get("state"), query.get("district"));
    },
    write(query: URLSearchParams) {
      for (const [key, value] of Object.entries({ state: chosen.state?.lgd_code, district: chosen.district?.lgd_code, find: chosen.find })) {
        if (value) query.set(key, value); else query.delete(key);
      }
    },
    /** A whole fire ID opens its page, also when the fire is not in this time or place. */
    lead(shown: number) {
      elsewhere.hidden = shown > 0 || !validId(chosen.find);
      if (elsewhere.hidden) return;
      const page = link("Open its page", firePageHref(chosen.find));
      page.dataset.proseLink = "";
      elsewhere.replaceChildren("This fire is not in the time and place that you chose. ", page);
    },
  };
}

export interface DayTotals { title: string; note: string; days: [string, number][]; first: string; last: string; subject: string; since: string; running: boolean }
/** Draw the totals of places and days above a list of fires. */
export function fireTotals(host: HTMLElement, areas: Areas, pick: (state?: string, district?: string) => void) {
  const part = (name: string) => host.querySelector<HTMLElement>(`[data-${name}]`)!;
  const more = part("all-places");
  let turn = 0;
  return {
    /** A busy month of India lists only its biggest fires. Its counts then come from the numbers of the whole month. */
    async places(fires: readonly ListedFire[], { state, district }: Filters, whole?: MonthSummary) {
      const current = ++turn, places = state ? await areas.districts(state).catch(() => []) : areas.index.states;
      if (current !== turn) return;
      part("by-place").hidden = Boolean(district) || !fires.length;
      part("by-place-title").textContent = state ? "By district" : "By state";
      const counted = new Map(whole?.states.map(([code, , , count]) => [code, count]));
      const rows = (whole ? places.map(place => ({ place, count: counted.get(place.lgd_code) ?? 0 })).sort((a, b) => b.count - a.count || a.place.name.localeCompare(b.place.name))
        : countPlaces(fires, places, state)).filter(({ count }) => count);
      const missing = (whole?.large_fires ?? fires.length) - rows.reduce((sum, { count }) => sum + count, 0);
      part("unplaced").hidden = !missing;
      part("unplaced").textContent = `${formatCount(missing)} more ${missing === 1 ? "lies" : "lie"} where our boundaries name no ${state ? "district" : "state"}.`;
      const show = (all: boolean) => {
        fillRows(part("place-rows"), rows.slice(0, all ? undefined : firesAtOnce).map(({ place, count }) => ({
          label: displayPlace(place.name), count, choose: () => state ? pick(state.lgd_code, place.lgd_code) : pick(place.lgd_code) })));
        more.hidden = all || rows.length <= firesAtOnce;
      };
      more.textContent = `See all ${rows.length} ${state ? "districts" : "states"}`;
      more.onclick = () => { show(true); part("place-rows").querySelectorAll("button")[firesAtOnce]?.focus(); };
      show(false);
    },
    /** The bars of the chosen days are darker than the others. */
    days({ title, note, days, first, last, subject, since, running }: DayTotals, chosenDays = Infinity) {
      part("by-day-title").textContent = title;
      part("by-day-note").textContent = note;
      drawDays(part("days"), days, subject, since)({ days: chosenDays });
      part("first-day").textContent = first;
      part("last-day").textContent = last;
      dayNumbers(part("day-numbers"), days, subject, "Possible fires", running);
    },
  };
}
