import { listFires } from "../../lib/dossier/data";
import { biggestFire, isMonth, monthDays, newestFire, openMonths, type Months, type MonthSummary } from "../../lib/fire-map/months";
import { patientFetch } from "../../lib/fire-map/patience";
import { openPublication, type FireGroup } from "../../lib/fire-map/publication";
import { formatCount } from "../../lib/numbers";
import { firePageHref } from "../../lib/pages";
import { displayPlace, pageAreas, type Areas } from "../../lib/portal/areas";
import { dateLabel, istDate, plusDays, seasonLabel } from "../../lib/portal/charts";
import { element } from "../../lib/portal/dom";
import { fireFilters, fireTotals, placeWords } from "../browse";
import { countDays, liveFires, matches, monthFires, partWords, type ListedFire } from "../fire-list";
import { byForestSurveyRule } from "../large-rule";
import { seenOver, seenWords } from "../passes-time";
import { sayWhenSlow } from "../../lib/slow";
import { ago, showCutoff } from "../cutoff";
import { choice, drawBig, fillRows, steps, type Row } from "../draw";
import { monthChoice, monthWords, sourceLine } from "../month";
import { dayOf, fireRows, firesAtOnce } from "../month-view";
import { times } from "../times";
import type { FireMapCanvas } from "./canvas";
import { nameFontReady, onTheme } from "./colours";
import { india, placeCard, roomAround, type Bounds, type Labels, type Mark } from "./view";

const dayMs = 86_400_000;
const recentDays = 3;
/** The files of past months start in this season. */
const firstSeason = 2023;

/** The year a season starts in. A season runs from 1 November. */
export function seasonOf(date: string) {
  const [year, month] = istDate(Date.parse(date)).split("-").map(Number);
  return month < 11 ? year - 1 : year;
}

/** The large fires of the last days, of a season or of a past month on a map. */
export function largeFires(root: HTMLElement, endpoint: string) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const seasonPick = part<HTMLSelectElement>("season");
  const phone = matchMedia("(width < 960px)");
  const day = (date: string) => dateLabel(istDate(Date.parse(date)));
  const count = (fire: ListedFire) => `${formatCount(fire.hotspots)} hotspot${fire.hotspots === 1 ? "" : "s"}`;
  let areas: Areas;
  let months: Months | null = null;
  let filters: ReturnType<typeof fireFilters> | undefined;
  let totals: ReturnType<typeof fireTotals>;
  let source: ReturnType<typeof sourceLine>;
  /** Every large fire with a page, or only the ones of the chosen month and state. */
  let live: Promise<{ fires: ListedFire[]; asOf: string }> | undefined;
  let listed: ReturnType<typeof listFires> | undefined;
  let fires: ListedFire[] = [];
  let summary: MonthSummary | undefined;
  /** The numbers of a busy month in India, when the list has only its biggest fires. */
  let whole: MonthSummary | undefined;
  let labels: Labels | undefined;
  let cutoff = 0, current = 0, season = 0, order = "big", tries = 0, turn = 0;
  /** A key of the recent times, or a month such as 2025-03. */
  let time = "season";
  let fire: ListedFire | undefined;
  let here: ListedFire[] = [];
  let canvas: FireMapCanvas | undefined;

  const isRecent = (item: ListedFire) => cutoff - Date.parse(item.last) <= recentDays * dayMs;
  const running = () => time !== "season" || season === current;
  const inTime = () => {
    if (isMonth(time)) return fires;
    const span = times.find(({ key }) => key === time)!.days;
    return time === "season" ? fires.filter(item => seasonOf(item.first) === season) : fires.filter(item => cutoff - Date.parse(item.last) <= span * dayMs);
  };
  /** An old fire shows its date, and a past month has no fire "3 hours ago". */
  const seen = (item: ListedFire) => !isMonth(time) && cutoff - Date.parse(item.last) < 14 * dayMs ? ago(item.last) : day(item.last);

  function address(push: boolean) {
    const url = new URL(location.href), query = url.searchParams;
    const set = (key: string, value: string | false | undefined) => { if (value) query.set(key, value); else query.delete(key); };
    set("window", time !== "season" && time);
    set("season", time === "season" && season !== current && String(season));
    filters?.write(query);
    set("fire", fire?.id);
    if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
  }
  const readList = () => listed ??= listFires(tries++ > 0).catch(error => { listed = undefined; throw error; });
  /** Read the fires of a time. The whole list is large, so a past month does not load it. */
  async function readTime(key: string) {
    if (months?.has(key)) {
      return monthFires(months, key, filters!.chosen);
    }
    live ??= readList().then(({ items, asOf, updatedAt }) => {
      const time = asOf ?? updatedAt;
      if (!time || !Number.isFinite(Date.parse(time))) throw new Error("The fire list has no time");
      return { fires: liveFires(items.filter(item => item.tier === "large"), areas.index.states).sort(biggestFire), asOf: time };
    }).catch(error => { live = listed = undefined; throw error; });
    const { fires, asOf } = await live;
    updated(asOf);
    return { fires, summary: undefined, whole: undefined };
  }
  /** The times end with the newest data. */
  function updated(asOf: string) {
    cutoff = Date.parse(asOf);
    current = seasonOf(asOf);
  }
  async function readAddress() {
    const query = new URLSearchParams(location.search), asked = query.get("window") ?? "", wanted = query.get("fire");
    const own = ++turn;
    // The place comes first, because a month reads the fires of the chosen state only.
    if (!await filters!.read(query)) return false;
    let next = months?.has(asked) || times.some(({ key }) => key === asked) ? asked : "season";
    let found = await readTime(next), open = found.fires.find(item => item.id === wanted);
    if (wanted && !open && found.whole) {
      const every = await monthFires(months!, next, { find: wanted });
      open = every.fires.find(item => item.id === wanted);
      if (open) found.fires.push(open);
    }
    if (wanted && !open && isMonth(next)) {
      // A shared link to one fire works also when its month has changed.
      const all = await readTime("season");
      open = all.fires.find(item => item.id === wanted);
      if (open) [next, found] = ["season", all];
    }
    if (own !== turn) return false;
    const year = open && next === "season" ? seasonOf(open.first) : Number(query.get("season"));
    [time, fires, summary, whole, fire, here] = [next, found.fires, found.summary, found.whole, open, []];
    listSeasons();
    season = [...seasonPick.options].some(option => option.value === String(year)) ? year : current;
    return true;
  }
  function listSeasons() {
    // By the rule of the Forest Survey of India a past season has too many fires for one list. Its months have them.
    const rule = byForestSurveyRule(areas.version);
    const years = new Set([current, ...isMonth(time) || rule ? [] : fires.map(item => seasonOf(item.first))]);
    if (months?.rows.length && !rule) for (let year = firstSeason; year < current; year++) years.add(year);
    seasonPick.replaceChildren(...[...years].sort((a, b) => b - a)
      .map(year => new Option(year === current ? "This season" : seasonLabel(year), String(year))));
  }

  const pickTime = choice(part("times"), value => void goTo(value));
  const pickMonth = monthChoice(root, month => void goTo(month ?? "season"));
  async function goTo(next: string) {
    const own = ++turn;
    part("trouble").hidden = true;
    try {
      const found = await readTime(next);
      if (own !== turn) return;
      [time, fires, summary, whole, season, fire, here] = [next, found.fires, found.summary, found.whole, current, undefined, []];
      listSeasons();
      render(true);
    } catch {
      if (own !== turn) return;
      // The earlier time stays, with its numbers.
      showTime();
      part("list-problem").hidden = false;
    }
  }
  function showTime() {
    pickTime(isMonth(time) ? "" : time);
    pickMonth.show(isMonth(time) ? time : undefined, new URLSearchParams(location.search).get("window") ?? undefined);
    part("season-room").hidden = time !== "season" || seasonPick.options.length < 2;
    seasonPick.value = String(season);
  }

  const rowOf = (item: ListedFire): Row => ({ label: "", count: item.hotspots, choose: () => choose(item, true) });
  /** Six fires at a time, with the names of their districts. */
  const list = (section: string, rows: string) => {
    let named = 0;
    return steps<ListedFire>(part(section), firesAtOnce, async items => {
      const own = ++named, { state, district } = filters!.chosen;
      const texts = await fireRows(areas, items, district ? "district" : state ? "state" : "india", item => seenWords(item, isMonth(time) ? dayOf(istDate(Date.parse(item.last))) : seen(item as ListedFire))).catch(() => []);
      if (own === named) fillRows(part(rows), texts.map(({ label, detail }, i) => ({ ...rowOf(items[i]), label, detail })));
    });
  };
  const fillFires = list("fire-list", "fire-rows"), fillHere = list("here-view", "here-rows");

  function showList() {
    if (!filters) return;
    const { chosen } = filters, all = inTime().filter(item => matches(item, chosen)), place = placeWords(chosen);
    const words = isMonth(time) ? `last seen in ${monthWords(months!, time)}` : time !== "season" ? `last seen in the ${times.find(({ key }) => key === time)!.words}`
      : `first seen ${season === current ? "this season" : `in ${seasonLabel(season)}`}`;
    showTime();
    if (isMonth(time)) void source.month(months!, time); else { source.today(); showCutoff(part("cutoff"), new Date(cutoff).toISOString()); }
    const number = whole?.large_fires ?? all.length;
    drawBig(part("count"), formatCount(number));
    part("unit").textContent = `large possible fire${number === 1 ? "" : "s"}${place ? ` in ${place}` : ""} ${words}`;
    part("status").textContent = `${formatCount(number)} ${part("unit").textContent}`;
    document.title = `${place ? `Large fires in ${place}` : "Large fires"} | Open FIMRA`;
    const recent = all.filter(isRecent).length;
    part("recent").textContent = time === "season" && season === current ? ` Seen in the last 3 days: ${formatCount(recent)}.` : "";
    part("list-problem").hidden = true;
    part("fire-list").hidden = !all.length;
    part("none").hidden = all.length > 0;
    filters.lead(all.length);
    // The newest of the biggest fires would not be the newest fires.
    part("order").hidden = Boolean(whole);
    part("part-note").hidden = !whole;
    part("part-note").textContent = whole ? partWords(all.length, number) : "";
    fillFires(order === "new" && !whole ? [...all].sort(newestFire) : all);
    void totals.places(all, chosen, whole);
    part("by-day").hidden = time === "24h";
    if (summary) {
      const first = summary.first_day, last = plusDays(first, summary.days.length - 1), until = Boolean(summary.until);
      totals.days({ title: "Last seen each day", note: "Each fire counts once, on the day that a satellite last saw it.", running: until,
        days: whole ? monthDays({ first_day: first, days: whole.large_days }) : countDays(all.map(item => item.last), first, last), first: dayOf(first), last: until ? "Today so far" : dayOf(last),
        subject: "Large possible fires last seen each day", since: `in ${monthWords(months!, time)}` });
    } else if (time === "season") {
      const first = `${season}-11-01`, end = `${season + 1}-06-30`, last = season === current ? istDate(cutoff) : end;
      totals.days({ title: "First seen each day", note: "Each fire counts once, on the day that a satellite first saw it.", running: season === current,
        days: countDays(all.map(item => item.first), first, last), first: "1 Nov", last: season === current ? "Today so far" : "30 Jun",
        subject: "Large possible fires first seen each day", since: `since ${dateLabel(first)}` });
    } else {
      const last = istDate(cutoff), first = istDate(cutoff - 7 * dayMs);
      totals.days({ title: "Last seen each day", note: "Each fire counts once, on the day that a satellite last saw it.", running: true,
        days: countDays(all.map(item => item.last), first, last), first: dayOf(first), last: "Today so far",
        subject: "Large possible fires last seen each day", since: "in the last 7 days" });
    }
  }
  function showHere() {
    part("here-title").textContent = `${formatCount(here.length)} large possible fires here`;
    fillHere(here);
    part("status").textContent = part("here-title").textContent;
  }
  async function showFire(item: ListedFire) {
    const [{ label }] = await fireRows(areas, [item]).catch(() => [{ label: "a district we could not name" }]);
    if (fire !== item) return;
    const state = areas.index.states.find(place => place.lgd_code === item.state)?.name ?? item.stateName;
    part("fire-title").textContent = `Large possible fire in ${label === "District not known" ? "a district we could not name" : label}`;
    part("fire-state").textContent = [state && displayPlace(state), seenOver(item.first, item.last)].filter(Boolean).join(" · ");
    drawBig(part("fire-ago"), seen(item));
    part<HTMLAnchorElement>("fire-link").href = firePageHref(item.id, item);
    // A large fire of a past season can have a page with the same facts only.
    part("page-note").hidden = isMonth(time);
    const facts = [["First seen", day(item.first)], ["Last seen", day(item.last)], ["VIIRS hotspots", formatCount(item.hotspots)],
      ...item.most ? [["Most in one pass", formatCount(item.most)]] : []];
    part("facts").replaceChildren(...facts.map(([label, value]) => {
      const line = element("div");
      line.append(element("dt", label), element("dd", value));
      return line;
    }));
    part("status").textContent = `${part("fire-title").textContent}, last seen ${seen(item)}`;
    document.title = `${part("fire-title").textContent} | Open FIMRA`;
  }

  function drawMarks() {
    // The map can be ready while the page still reads its first fires.
    if (!filters || !season) return;
    const { chosen } = filters;
    // A full season or a busy month has thousands of large fires, so its dots are smaller.
    const share = running() && !isMonth(time) ? 1 : 12;
    canvas?.setMarks(inTime().filter(item => matches(item, chosen) || item === fire).flatMap((item): Mark[] => item.at
      ? [{ count: Math.max(1, item.hotspots / share), age: !isMonth(time) && isRecent(item) ? 0 : 3,
        group: { id: item.id, lon: item.at[0], lat: item.at[1] } as FireGroup }] : []), false);
    canvas?.choose(fire?.id ?? "");
    const { state, district } = chosen;
    canvas?.setFocus(district ? `district-${district.lgd_code}` : state ? `state-${state.lgd_code}` : "");
    part("day-key").hidden = !running() || isMonth(time);
    part("past-key").textContent = whole ? `The ${formatCount(fires.length)} biggest` : isMonth(time) ? monthWords(months!, time) : running() ? "Earlier" : seasonLabel(season);
  }
  function render(push = false) {
    part("start").hidden = true;
    part("list-view").hidden = Boolean(fire) || here.length > 0;
    part("here-view").hidden = Boolean(fire) || !here.length;
    part("fire-view").hidden = !fire;
    part("back").querySelector("span")!.textContent = here.length ? `${formatCount(here.length)} fires here` : "All large fires";
    showList();
    if (fire) void showFire(fire); else if (here.length) showHere();
    drawMarks();
    address(push);
  }
  const bounds = () => fire?.at ? roomAround([[...fire.at]]) : (filters?.chosen.district ?? filters?.chosen.state)?.map_bounds ?? india;

  function choose(item: ListedFire | undefined, fromList = false) {
    fire = item;
    render(true);
    part("panel").scrollTop = 0;
    if (fromList) {
      if (item || !here.length) canvas?.fit(bounds());
      part(item ? "fire-title" : here.length ? "here-title" : "title").focus({ preventScroll: !phone.matches });
    }
  }
  /** One press can mean several dots that lie on top of each other. */
  function press(ids: readonly string[]) {
    here = ids.length > 1 ? fires.filter(item => ids.includes(item.id)) : [];
    choose(here.length ? undefined : fires.find(item => item.id === ids[0]));
    if (here.length) part("here-title").focus({ preventScroll: !phone.matches });
  }
  async function changed(push: boolean) {
    if (isMonth(time)) {
      const own = ++turn, found = await readTime(time).catch(() => undefined);
      if (own !== turn) return;
      if (!found) { part("list-problem").hidden = false; return; }
      ({ fires, summary, whole } = found);
    }
    [fire, here] = [undefined, []];
    render(push);
    if (push) canvas?.fit(bounds());
  }

  const card = part("hover");
  function hover(what: string | null, x: number, y: number) {
    card.hidden = true;
    const [kind, code] = what?.split(" ") ?? [];
    let title: string | undefined, note = "";
    if (kind === "group") {
      const item = fires.find(({ id }) => id === code);
      if (item) { title = item.districtName ? displayPlace(item.districtName) : "Large possible fire"; note = `${count(item)}. ${seenWords(item, seen(item))}`; }
    } else if (kind) {
      const name = (kind === "state" ? labels?.states : labels?.districts)?.find(([id]) => String(id) === code)?.[1];
      title = name && displayPlace(name);
    }
    if (!title) return;
    card.replaceChildren(element("b", title), ...(note ? [element("span", note)] : []));
    placeCard(card, part("stage"), x, y);
  }

  /** Where the map went when it started. The address can name a state or a fire that comes later. */
  let at: Bounds | undefined;
  function follow() {
    drawMarks();
    const wanted = bounds();
    if (canvas && areas && String(at) !== String(wanted)) canvas.fit(wanted, true);
    at = wanted;
  }

  /** Asks again for the parts of the map that did not load. */
  let mend: (() => void) | undefined;
  /** While the list has failed as well, its own message and button are enough. */
  function showTrouble() {
    part("trouble").hidden = !mend || !part("failed").hidden;
  }

  let starting: Promise<void> | undefined;
  async function startCanvas() {
    const { indiaMap } = openPublication(endpoint, location.href);
    const trouble = () => {
      mend = () => {
        canvas!.redraw();
        if (!labels) readNames().catch(trouble);
      };
      showTrouble();
    };
    async function readNames() {
      const response = await patientFetch((await indiaMap()).labels);
      if (!response.ok) throw new Error("Names unavailable");
      labels = await response.json() as Labels;
      canvas?.setLabels(labels);
    }
    const names = readNames();
    names.catch(() => { /* Said once the map is there. */ });
    const [{ makeMap }] = await Promise.all([import("./canvas"), nameFontReady()]);
    canvas = await makeMap(part("canvas"), indiaMap, {
      bounds: at = bounds(), hover, moved: () => {},
      mark: (_, all) => press(all),
      place: (code, district) => {
        if (!filters) return;
        const { state } = filters.chosen;
        // The first press chooses the state, and the next one a district in it.
        void filters.pick(code, state?.lgd_code === code ? district ?? undefined : undefined);
      },
      trouble,
    });
    part("tools").hidden = !areas;
    part("stage").dataset.ready = "";
    canvas.map.on("movestart", () => { card.hidden = true; });
    follow();
    onTheme(() => canvas!.setTheme());
    if (labels) canvas.setLabels(labels);
    names.catch(trouble);
  }

  async function openMap() {
    part("no-map").hidden = true;
    if (canvas) return;
    await (starting ??= startCanvas().catch(() => { part("no-map").hidden = false; }).finally(() => { starting = undefined; }));
  }
  part("start-again").addEventListener("click", () => void openMap());
  function mendMap() {
    const again = mend;
    mend = undefined;
    showTrouble();
    again?.();
  }
  part("trouble-retry").addEventListener("click", mendMap);

  async function load() {
    part("failed").hidden = true;
    part("start").hidden = false;
    const done = sayWhenSlow(part("loading"));
    // The map does not wait for the fires.
    void openMap();
    mendMap();
    try {
      // The months keep their fires apart, so only the other times need the whole list.
      if (!isMonth(new URLSearchParams(location.search).get("window"))) readList().catch(() => { /* Said below. */ });
      areas = await pageAreas(endpoint);
      months = await openMonths(areas.version).catch(() => null);
      updated(areas.index.as_of);
      source ??= sourceLine(part("cutoff"));
      filters ??= fireFilters(part("filters"), areas, changed);
      totals ??= fireTotals(part("totals"), areas, (state, district) => void filters!.pick(state, district));
      pickMonth.fill(months);
      await readAddress();
      render();
      follow();
      part("tools").hidden = !canvas;
    } catch {
      part("start").hidden = true;
      part("failed").hidden = false;
      showTrouble();
    } finally {
      done();
    }
  }

  choice(part("order"), value => { order = value; showList(); });
  seasonPick.addEventListener("change", () => {
    [season, fire, here] = [Number(seasonPick.value), undefined, []];
    render(true);
  });
  part("back").addEventListener("click", () => choose(undefined, true));
  part("here-back").addEventListener("click", () => { here = []; choose(undefined, true); });
  part("retry").addEventListener("click", () => void load());
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-zoom]")) button.addEventListener("click", () => {
    if (button.dataset.zoom !== "india") canvas?.zoom(button.dataset.zoom === "in" ? 1 : -1);
    else if (filters?.chosen.state || filters && fire) void filters.pick();
    else canvas?.fit(india);
  });
  addEventListener("popstate", async () => {
    if (!filters || !await readAddress().catch(() => false)) return;
    render();
    canvas?.fit(bounds());
  });
  void load();
}
