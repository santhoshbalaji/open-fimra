import "./large.css";
import { validId } from "../../lib/dossier/data";
import { monthDays, newestFire, type Months, type MonthSummary } from "../../lib/fire-map/months";
import { formatCount } from "../../lib/numbers";
import { firePageHref, pageHref } from "../../lib/pages";
import { numbersHref } from "../number-links";
import { displayPlace, type Areas, type Place } from "../../lib/portal/areas";
import { dateLabel, istDate, seasonLabel } from "../../lib/portal/charts";
import { link } from "../../lib/portal/dom";
import { sayWhenSlow } from "../../lib/slow";
import { fireTotals } from "../browse";
import { ago } from "../cutoff";
import { choice, drawBig, fillRows, steps } from "../draw";
import { inFirePlace, inWindow as firesInWindow, seasonOf, countDays, monthFires, partWords, type ListedFire } from "../fire-list";
import { largeDirectory } from "../large-directory";
import { byForestSurveyRule, showRule } from "../large-rule";
import { monthWords } from "../month";
import { dayOf, fireRows, firesAtOnce } from "../month-numbers";
import { seenWords } from "../passes-time";
import type { Time } from "../times";
import { ageAt, type Mark } from "./view";

const dayMs = 86_400_000;
/** The files of past months start in this season. */
const firstSeason = 2023;
const day = (date: string) => dateLabel(istDate(Date.parse(date)));
const point = ({ id, at }: ListedFire) => at && { id, lon: at[0], lat: at[1] };
interface View {
  areas: Areas;
  place?: Place;
  time: Time;
  months: Months | null;
  month?: string;
  year?: number;
  find: string;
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
  const results = part("fire-results"), list = part("large-list"), hereView = part("here-view");
  let view: View | undefined;
  let data: ReturnType<typeof largeDirectory> | undefined, version: Areas["version"] | undefined, tries = 0;
  let inWindow: ListedFire[] = [], shown: ListedFire[] = [], here: ListedFire[] = [];
  let cutoff = 0, year = 0, current = 0, turn = 0, whole: MonthSummary | undefined, summary: MonthSummary | undefined;
  let order = "big";
  let totals: ReturnType<typeof fireTotals> | undefined;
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
    const seasonal = !month && time.key === "season";
    const running = summary ? Boolean(summary.until) : !seasonal || year === current;
    const last = summary ? summary.last_day : running ? istDate(cutoff) : `${year + 1}-06-30`;
    const first = summary ? summary.first_day : seasonal ? `${year}-11-01` : istDate(cutoff - 7 * dayMs);
    const event = "Last";
    totals!.days({ title: `${event} seen each day`, note: `Each fire counts once, on the day that a satellite ${event.toLowerCase()} saw it.`,
      days: whole ? monthDays({ first_day: first, days: whole.large_days }) : countDays(shown.map(item => item.last), first, last),
      first: dayOf(first), last: running ? "Today so far" : dayOf(last), subject: `Large possible fires ${event.toLowerCase()} seen each day`,
      since: month ? `in ${monthWords(months!, month)}` : seasonal ? `since ${dateLabel(first)}` : "in the last 7 days", running });
  }

  function showHere() {
    list.hidden = true;
    hereView.hidden = false;
    const title = part("here-title");
    title.textContent = `${formatCount(here.length)} large possible fires here`;
    fillHere(here);
    focus(title);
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
    }
    if (!view || view.areas !== next.areas) totals = fireTotals(host, next.areas, options.place);
    view = next;
    showRule(host, next.areas.version);
    host.hidden = false;
    retry.hidden = true;
    loading.hidden = !list.hidden || !hereView.hidden;
    loading.textContent = "Loading fires…";
    const done = sayWhenSlow(loading);
    const { areas, place, month, months, time, find, accept } = next;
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
        for (const item of live.fires) years.add(seasonOf(Date.parse(item.last)));
        if (months?.rows.length) for (let at = firstSeason; at < current; at++) years.add(at);
      }
      const asked = next.year;
      year = asked && years.has(asked) ? asked : current;
      seasonPick.replaceChildren(...[...years].sort((a, b) => b - a).map(at => new Option(at === current ? "This season" : seasonLabel(at), String(at))));
      seasonPick.value = String(year);
      part("season-room").hidden = Boolean(month) || time.key !== "season" || years.size < 2;
      const fires = archive?.fires ?? firesInWindow(live!, time, year);
      summary = archive?.summary;
      whole = archive?.whole;
      inWindow = fires.filter(item => item.id.includes(find) && (!accept || accept(item)));
      shown = inWindow.filter(item => inFirePlace(item, place));
      const count = whole?.large_fires ?? shown.length;
      const last = shown.reduce<string | undefined>((latest, item) => !latest || Date.parse(item.last) > Date.parse(latest) ? item.last : latest, undefined);
      drawBig(part("large-count"), formatCount(count));
      const words = month ? `last seen in ${monthWords(months!, month)}` : time.key !== "season" ? `seen in the ${time.words}`
        : `last seen ${year === current ? "this season" : `in ${seasonLabel(year)}`}`;
      part("large-unit").textContent = `large possible fire${count === 1 ? "" : "s"} ${words}`;
      part("recent").textContent = !month && time.key === "season" && year === current
        ? ` Seen in the last 3 days: ${formatCount(shown.filter(item => cutoff - Date.parse(item.last) <= 3 * dayMs).length)}.` : "";
      part("large-none").hidden = count > 0;
      const elsewhere = part("elsewhere");
      elsewhere.hidden = !(validId(find) && !count);
      if (!elsewhere.hidden) {
        const page = link("Open its page", firePageHref(find));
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
      part<HTMLAnchorElement>("large-numbers").href = numbersHref(pageHref("dossier"), {
        window: month ?? time.key, large: true, state: state?.lgd_code, district: district?.lgd_code, find,
        season: !month && time.key === "season" && year !== current ? year : undefined,
      });
      part("listed-number").textContent = count ? `All ${formatCount(count)} large fires` : "";
      showOrder();
      void totals!.places(shown, { state, district, find }, whole).then(() => {
        if (turn === own) part("by-place").hidden = order !== "places" || Boolean(district) || !shown.length;
      });
      showDays();
      loading.hidden = true;
      list.hidden = Boolean(here.length);
      hereView.hidden = !here.length;
      if (here.length) showHere();
      options.showed({ count, last, date: live?.date ?? date });
    } catch {
      if (own !== turn) return;
      inWindow = shown = [];
      list.hidden = hereView.hidden = true;
      loading.textContent = "Couldn’t load the fires.";
      loading.hidden = retry.hidden = false;
      throw new Error("Large fires unavailable");
    } finally {
      done();
    }
  }
  retry.addEventListener("click", () => { if (view) void show(view).catch(() => {}); });
  seasonPick.addEventListener("change", () => options.season(Number(seasonPick.value)));
  part("here-back").addEventListener("click", () => { here = []; options.choose(); });

  return {
    show,
    hide() {
      turn++;
      view = undefined;
      inWindow = shown = here = [];
      host.hidden = list.hidden = hereView.hidden = true;
    },
    marks(): Mark[] {
      return shown.flatMap(item => {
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
    item: (id: string) => shown.find(item => item.id === id),
    mark(id: string, ids: readonly string[]) {
      here = ids.length > 1 ? shown.filter(item => ids.includes(item.id)) : [];
      if (here.length > 1) { options.choose(); return; }
      here = [];
      options.choose(id);
    },
    hover(id: string) {
      const item = shown.find(fire => fire.id === id);
      return item && { title: item.districtName ? displayPlace(item.districtName) : "Large possible fire",
        note: `${formatCount(item.hotspots)} hotspots. ${seenWords(item, seen(item))}` };
    },
  };
}
