import "./large.css";
import { validId } from "../../lib/dossier/data";
import { monthDays, newestFire, type Months, type MonthSummary } from "../../lib/fire-map/months";
import { formatCount } from "../../lib/numbers";
import { firePageHref, pageHref } from "../../lib/pages";
import { displayPlace, type Areas, type Place } from "../../lib/portal/areas";
import { dateLabel, istDate, seasonLabel } from "../../lib/portal/charts";
import { element, link } from "../../lib/portal/dom";
import { sayWhenSlow } from "../../lib/slow";
import { fireTotals } from "../browse";
import { ago } from "../cutoff";
import { choice, drawBig, fillRows, steps } from "../draw";
import { countDays, monthFires, partWords, type ListedFire } from "../fire-list";
import { largeDirectory, inFirePlace, inLastDays } from "../large-directory";
import { byForestSurveyRule, showRule } from "../large-rule";
import { monthWords } from "../month";
import { dayOf, fireRows, firesAtOnce } from "../month-view";
import { seenOver, seenWords } from "../passes-time";
import type { Time } from "../times";
import { ageAt, type Mark } from "./view";

const dayMs = 86_400_000;
/** The files of past months start in this season. */
const firstSeason = 2023;
const day = (date: string) => dateLabel(istDate(Date.parse(date)));
const point = ({ id, at }: ListedFire) => at && { id, lon: at[0], lat: at[1] };
const seasonOf = (cutoff: number) => {
  const [year, month] = istDate(cutoff).split("-").map(Number);
  return month < 11 ? year - 1 : year;
};

interface View {
  areas: Areas;
  place?: Place;
  time: Time;
  months: Months | null;
  month?: string;
  year?: number;
  find: string;
  fire?: string;
  accept?: (item: ListedFire) => boolean;
}

/** Directory data and the Large fires content of the shared map panel. */
export function largePanel(host: HTMLElement, options: {
  choose: (fire?: string, fit?: ListedFire, button?: HTMLButtonElement) => void;
  season: (year: number) => void;
  place: (state?: string, district?: string) => void;
  showed: (result: { count: number; last?: string; date: string }) => void;
}) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => host.querySelector<T>(`[data-${name}]`)!;
  const seasonPick = part<HTMLSelectElement>("season"), loading = part("loading-fires"), retry = part("retry-fires");
  const results = part("fire-results"), list = part("large-list"), hereView = part("here-view"), fireView = part("fire-view");
  const hideFire = () => { if (fireView) fireView.hidden = true; };
  let view: View | undefined;
  let data: ReturnType<typeof largeDirectory> | undefined, version: Areas["version"] | undefined, tries = 0;
  let inWindow: ListedFire[] = [], shown: ListedFire[] = [], here: ListedFire[] = [];
  let selected: ListedFire | undefined;
  let cutoff = 0, year = 0, current = 0, turn = 0, whole: MonthSummary | undefined, summary: MonthSummary | undefined;
  let order = "big";
  let totals: ReturnType<typeof fireTotals> | undefined;
  let fitOnRead = false;
  const seen = (item: ListedFire) => !view?.month && cutoff - Date.parse(item.last) < 14 * dayMs ? ago(item.last) : day(item.last);
  const phone = matchMedia("(width < 960px)");
  const focus = (where: HTMLElement) => where.focus({ preventScroll: !phone.matches });

  const fill = (section: HTMLElement, rows: string, pageSize: number) => {
    let named = 0;
    return steps<ListedFire>(section, pageSize, async items => {
      const own = ++named;
      const active = view!;
      const { place } = active;
      const text = await fireRows(active.areas, items, place?.state_lgd_code ? "district" : place ? "state" : "india",
        item => seenWords(item, active.month ? dayOf(istDate(Date.parse(item.last))) : seen(item as ListedFire))).catch(() => []);
      if (own !== named || view !== active) return;
      fillRows(part(rows), text.map(({ label, detail }, i) => ({ label, detail, count: items[i].hotspots,
        choose: button => {
          fitOnRead = true;
          const item = items[i];
          options.choose(item.id, { ...item, districtName: place?.state_lgd_code ? place.name : label }, button);
        } })));
    });
  };
  const fillFires = fill(part("fire-list"), "fire-rows", 5), fillHere = fill(hereView, "here-rows", firesAtOnce);

  function showOrder() {
    if (!view) return;
    const byPlace = order === "places";
    results.hidden = byPlace;
    part("by-place").hidden = !byPlace || !shown.length || Boolean(view.place?.state_lgd_code);
    part("fire-list-unit").textContent = byPlace ? "Large possible fires" : "Hotspots";
    if (!byPlace) fillFires(order === "new" && !whole ? [...shown].sort(newestFire) : shown);
  }
  results.after(part("by-place"));
  const selectOrder = choice(part("order"), value => { order = value; showOrder(); });

  function showDays() {
    const { month, months, time } = view!;
    part("by-day").hidden = time.key === "24h" && !month;
    const firstSeen = !month && time.key === "season";
    const running = summary ? Boolean(summary.until) : !firstSeen || year === current;
    const last = summary ? summary.last_day : running ? istDate(cutoff) : `${year + 1}-06-30`;
    const first = summary ? summary.first_day : firstSeen ? `${year}-11-01` : istDate(cutoff - 7 * dayMs);
    const event = firstSeen ? "First" : "Last", field = firstSeen ? "first" : "last";
    totals!.days({ title: `${event} seen each day`, note: `Each fire counts once, on the day that a satellite ${event.toLowerCase()} saw it.`,
      days: whole ? monthDays({ first_day: first, days: whole.large_days }) : countDays(shown.map(item => item[field]), first, last),
      first: dayOf(first), last: running ? "Today so far" : dayOf(last), subject: `Large possible fires ${event.toLowerCase()} seen each day`,
      since: month ? `in ${monthWords(months!, month)}` : firstSeen ? `since ${dateLabel(first)}` : "in the last 7 days", running });
  }

  function showHere() {
    list.hidden = true;
    hideFire();
    hereView.hidden = false;
    const title = part("here-title");
    title.textContent = `${formatCount(here.length)} large possible fires here`;
    fillHere(here);
    focus(title);
  }
  async function showFire(item: ListedFire, own: number) {
    const { areas, month } = view!;
    const title = part("fire-title");
    title.textContent = `Large possible fire in ${item.districtName ? displayPlace(item.districtName) : "a district we could not name"}`;
    const state = areas.index.states.find(place => place.lgd_code === item.state)?.name ?? item.stateName;
    part("fire-state").textContent = [state && displayPlace(state), seenOver(item.first, item.last)].filter(Boolean).join(" · ");
    drawBig(part("fire-ago"), seen(item));
    part<HTMLAnchorElement>("fire-link").href = firePageHref(item.id, item);
    part("page-note").hidden = Boolean(month);
    part("large-back").querySelector("span")!.textContent = here.length ? `${formatCount(here.length)} fires here` : "All large fires";
    const facts = [["First seen", day(item.first)], ["Last seen", day(item.last)], ["VIIRS hotspots", formatCount(item.hotspots)],
      ...item.most ? [["Most in one pass", formatCount(item.most)]] : []];
    part("fire-facts").replaceChildren(...facts.map(([label, value]) => {
      const line = element("div");
      line.append(element("dt", label), element("dd", value));
      return line;
    }));
    fireView.hidden = false;
    if (fitOnRead) focus(title);
    fitOnRead = false;
    const [{ label }] = await fireRows(areas, [item]).catch(() => [{ label: "District not known" }]);
    if (own === turn && label !== "District not known") title.textContent = `Large possible fire in ${label}`;
  }

  function readDirectory(areas: Areas) {
    if (version !== areas.version) {
      version = areas.version;
      data = undefined;
    }
    const reading = data ??= largeDirectory(areas.index.states, tries++ > 0);
    void reading.catch(() => { if (reading === data) data = undefined; });
    return reading;
  }

  async function show(next: View) {
    const own = ++turn;
    if (view && (next.place !== view.place || next.time !== view.time || next.month !== view.month || next.year !== view.year || next.find !== view.find)) {
      here = [];
      list.hidden = hereView.hidden = true;
      hideFire();
    }
    if (!view || view.areas !== next.areas) totals = fireTotals(host, next.areas, options.place);
    view = next;
    showRule(host, next.areas.version);
    host.hidden = false;
    retry.hidden = true;
    loading.hidden = !list.hidden || Boolean(fireView && !fireView.hidden) || !hereView.hidden;
    loading.textContent = "Loading fires…";
    const done = sayWhenSlow(loading);
    const { areas, place, month, months, time, find, fire, accept } = next;
    const state = place?.state_lgd_code ? areas.index.states.find(item => item.lgd_code === place.state_lgd_code) : place;
    const district = place?.state_lgd_code ? place : undefined;
    try {
      const date = areas.index.as_of;
      const live = month ? undefined : await readDirectory(areas);
      const archive = month ? await monthFires(months!, month, { state, find }) : undefined;
      if (own !== turn) return;
      cutoff = live?.cutoff ?? Date.parse(date);
      current = seasonOf(cutoff);
      const years = new Set([current]);
      if (live && !byForestSurveyRule(areas.version)) {
        for (const item of live.fires) years.add(seasonOf(Date.parse(item.first)));
        if (months?.rows.length) for (let at = firstSeason; at < current; at++) years.add(at);
      }
      const open = fire && (archive?.fires ?? live?.fires)?.find(item => item.id === fire) || undefined;
      const asked = next.year ?? (open && seasonOf(Date.parse(open.first)));
      year = asked && years.has(asked) ? asked : current;
      seasonPick.replaceChildren(...[...years].sort((a, b) => b - a).map(at => new Option(at === current ? "This season" : seasonLabel(at), String(at))));
      seasonPick.value = String(year);
      part("season-room").hidden = Boolean(month) || time.key !== "season" || years.size < 2;
      const fires = archive?.fires ?? (time.key === "season"
        ? live!.fires.filter(item => seasonOf(Date.parse(item.first)) === year) : inLastDays(live!, time.days));
      let chosen = open;
      if (fire && !chosen && month) {
        // A link may name a fire beyond the first page of the national archive, or one published since that month.
        if (archive?.whole) chosen = (await monthFires(months!, month, { state, find: fire })).fires.find(item => item.id === fire);
        if (!chosen) chosen = (await readDirectory(areas)).fires.find(item => item.id === fire);
        if (own !== turn) return;
      }
      selected = chosen;
      summary = archive?.summary;
      whole = archive?.whole;
      inWindow = fires.filter(item => item.id.includes(find) && (!accept || accept(item)));
      shown = inWindow.filter(item => inFirePlace(item, place));
      const count = whole?.large_fires ?? shown.length;
      const last = shown.reduce<string | undefined>((latest, item) => !latest || Date.parse(item.last) > Date.parse(latest) ? item.last : latest, undefined);
      drawBig(part("large-count"), formatCount(count));
      const words = month ? `last seen in ${monthWords(months!, month)}` : time.key !== "season" ? `seen in the ${time.words}`
        : `first seen ${year === current ? "this season" : `in ${seasonLabel(year)}`}`;
      part("large-unit").textContent = `large possible fire${count === 1 ? "" : "s"} ${words}`;
      part("recent").textContent = !month && time.key === "season" && year === current
        ? ` Seen in the last 3 days: ${formatCount(shown.filter(item => cutoff - Date.parse(item.last) <= 3 * dayMs).length)}.` : "";
      part("large-none").hidden = count > 0;
      const elsewhere = part("elsewhere"), missing = fire && !selected ? fire : find;
      elsewhere.hidden = !(validId(missing) && (Boolean(fire) && !selected || !count));
      if (!elsewhere.hidden) {
        const page = link("Open its page", firePageHref(missing));
        page.dataset.proseLink = "";
        elsewhere.replaceChildren("This fire is not in the time and place that you chose. ", page);
      }
      const placesButton = part("large-places");
      placesButton.hidden = Boolean(district);
      placesButton.textContent = state ? "Districts" : "States";
      if (order === "places" && district || order === "new" && whole) order = "big";
      part("order").querySelector<HTMLButtonElement>('[value="new"]')!.hidden = Boolean(whole);
      selectOrder(order);
      part("part-note").hidden = !whole;
      part("part-note").textContent = whole ? partWords(shown.length, count) : "";
      part("fire-list").hidden = !shown.length;
      const numbers = new URL(pageHref("dossier"), location.href);
      if (state) numbers.searchParams.set("state", state.lgd_code);
      if (district) numbers.searchParams.set("district", district.lgd_code);
      numbers.hash = month ?? time.key;
      part<HTMLAnchorElement>("large-numbers").href = numbers.pathname + numbers.search + numbers.hash;
      part("listed-number").textContent = count ? `All ${formatCount(count)} large fires` : "";
      showOrder();
      void totals!.places(shown, { state, district, find }, whole).then(() => {
        if (turn === own) part("by-place").hidden = order !== "places" || Boolean(district) || !shown.length;
      });
      showDays();
      loading.hidden = true;
      list.hidden = Boolean(selected) || Boolean(here.length);
      hereView.hidden = Boolean(selected) || !here.length;
      if (fireView) fireView.hidden = !selected;
      if (selected && fireView) void showFire(selected, own);
      else if (here.length) showHere();
      options.showed({ count, last, date: live?.date ?? date });
    } catch {
      if (own !== turn) return;
      inWindow = shown = [];
      selected = undefined;
      list.hidden = hereView.hidden = true;
      hideFire();
      loading.textContent = "Couldn’t load the fires.";
      loading.hidden = retry.hidden = false;
      throw new Error("Large fires unavailable");
    } finally {
      done();
    }
  }
  retry.addEventListener("click", () => { if (view) void show(view).catch(() => {}); });
  seasonPick.addEventListener("change", () => options.season(Number(seasonPick.value)));
  part("large-back")?.addEventListener("click", () => { options.choose(); });
  part("here-back").addEventListener("click", () => { here = []; options.choose(); });

  return {
    show,
    hide() {
      turn++;
      view = undefined;
      inWindow = shown = here = [];
      selected = undefined;
      host.hidden = list.hidden = hereView.hidden = true;
      hideFire();
    },
    marks(): Mark[] {
      const items = selected && !shown.includes(selected) ? [...shown, selected] : shown;
      return items.flatMap(item => {
        const group = point(item);
        return group ? [{ group, count: 1, age: view?.month || cutoff - Date.parse(item.last) > 7 * dayMs ? 3 : ageAt(cutoff, item.last) }] : [];
      });
    },
    positions() { return inWindow.flatMap(item => point(item) ?? []); },
    /** The TV tour ranks states across India, even while it is showing just one of them. */
    topStates() {
      const counts = new Map(summary?.states.map(([code, , , count]) => [code, count] as const)
        ?? [...Map.groupBy(inWindow, item => item.state)].map(([code, items]) => [code, items.length] as const));
      return (view?.areas.index.states ?? []).map(item => ({ item, count: counts.get(item.lgd_code) ?? 0 }))
        .filter(({ count }) => count).sort((a, b) => b.count - a.count).slice(0, 5).map(({ item }) => item);
    },
    series() { return { cutoff, fires: shown }; },
    selected: () => selected,
    item: (id: string) => shown.find(item => item.id === id),
    mark(id: string, ids: readonly string[]) {
      here = ids.length > 1 ? shown.filter(item => ids.includes(item.id)) : [];
      if (here.length > 1) { options.choose(); return; }
      here = [];
      options.choose(id);
    },
    hover(id: string) {
      const item = id === selected?.id ? selected : shown.find(fire => fire.id === id);
      return item && { title: item.districtName ? displayPlace(item.districtName) : "Large possible fire",
        note: `${formatCount(item.hotspots)} hotspots. ${seenWords(item, seen(item))}` };
    },
  };
}
