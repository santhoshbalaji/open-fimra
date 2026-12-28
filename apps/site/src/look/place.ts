import { ask } from "./again";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import { openMonths } from "../lib/fire-map/months";
import { patientFetch } from "../lib/fire-map/patience";
import type { FireGroup } from "../lib/fire-map/publication";
import { formatCount } from "../lib/numbers";
import { firePageHref, pageHref } from "../lib/pages";
import { mapHref, numbersHref } from "./number-links";
import { areaPath, collect, displayPlace, openPage, placeHref, preparePlaceLinks, type Areas, type Place, type Summary } from "../lib/portal/areas";
import { dailySeries, orderedSeasons } from "../lib/portal/charts";
import { element } from "../lib/portal/dom";
import { findPlace } from "../lib/portal/find-place";
import { isPlaceKey, placeByCode } from "../lib/portal/place-key";
import { loadPanel } from "../lib/portal/panels";
import { stateNames } from "../lib/place-search";
import { shortTime } from "../lib/timestamps";
import { dayNumbers, drawBig, drawDays, drawMonths, pages, peakDay, timeChoice } from "./draw";
import { saveButton } from "./my-places";
import { largeDirectory } from "./large-directory";
import { inFirePlace, inWindow } from "./fire-list";
import { nearPosition, placeFires, type PlaceFire } from "./place-fires";
import { linkTable } from "./rows";
import { showSteady, type Labels } from "./map/view";
import { readForecast } from "./forecast";
import { keepMonthRoom, sourceLine } from "./month";
import { monthView } from "./month-view";
import { markTime, seenAgain, seenSince, type SeenAgain } from "./seen-again";
import { alertsFor, showOfficial } from "./official";
import { drawWeeks } from "./weeks";
import { times, type Time } from "./times";
import { compareSeasons } from "./numbers";
import { ago, showCutoff } from "./cutoff";

function showComparison(line: HTMLElement, current: number, previous: number) {
  const { change } = compareSeasons(current, previous);
  line.replaceChildren();
  if (change === null) line.append(`${formatCount(current)}, against ${formatCount(previous)} on the same days last season.`);
  else if (!change) line.append(element("b", "about the same"), " as the same days last season.");
  else line.append(element("b", `${Math.abs(change)}% ${change < 0 ? "lower" : "higher"}`), " than the same days last season.");
  line.hidden = false;
}

/** The rows that fit beside the map, and on a phone before scrolling. */
const firstRows = 6;

async function showDistricts(section: HTMLElement, areas: Areas, state: Place, summary: Summary, reading: Promise<Awaited<ReturnType<typeof largeDirectory>> | null> | undefined, largeMode: boolean) {
  const districts = await areas.districts(state);
  const byCode = new Map(districts.map(district => [district.lgd_code, district]));
  const list = section.querySelector<HTMLElement>("[data-rows]")!;
  const more = section.querySelector<HTMLButtonElement>("[data-more]")!;
  const none = section.querySelector<HTMLElement>("[data-none]")!;
  let everyDistrict: { place: Place; summary: Summary }[] | null = null;
  let directory: Awaited<ReturnType<typeof largeDirectory>> | null | undefined;
  let time: Time = times[0];
  function show(next: Time) {
    time = next;
    const rows = everyDistrict
      ? everyDistrict.map(entry => ({ place: entry.place, count: entry.summary.periods[time.period].map_detections }))
        .sort((a, b) => b.count - a.count || displayPlace(a.place.name).localeCompare(displayPlace(b.place.name)))
      : (summary.top_areas?.[time.period] ?? []).slice(0, firstRows).flatMap(([code, count]) => {
        const place = byCode.get(code);
        return place ? [{ place, count }] : [];
      });
    const fires = directory && inWindow(directory, time);
    list.replaceChildren(...rows.length ? [linkTable("Districts", ["District", "Hotspots", ...dossierEnabled ? ["Large possible fires"] : []],
      rows.map(({ place, count }) => ({
        label: displayPlace(place.name), href: numbersHref(placeHref(place), { window: time.key, large: largeMode }),
        cells: [count, ...dossierEnabled ? [fires
          ? fires.filter(fire => inFirePlace(fire, { ...place, state_lgd_code: state.lgd_code })).length : directory === null ? null : ""] : []],
      })), [1, 2])] : []);
    none.hidden = rows.length > 0;
  }
  void reading?.then(found => { directory = found; show(time); });
  more.textContent = `See all ${districts.length} districts`;
  more.hidden = districts.length < 2;
  more.addEventListener("click", async () => {
    more.disabled = true;
    more.textContent = "Loading districts…";
    try {
      everyDistrict = await collect(districts, async place => ({ place, summary: await areas.summary(place) }));
      show(time);
      more.hidden = true;
      list.querySelector("a")?.focus();
    } catch {
      more.textContent = "Couldn’t load every district. Try again";
      more.disabled = false;
    }
  });
  section.hidden = false;
  return {
    show,
    setDirectory(found: typeof directory) { directory = found; show(time); },
  };
}

/** List every possible fire of a district, so that two with the same time can be told apart. */
function showFiresHere(section: HTMLElement, endpoint: string, areas: Areas, place: Place, state: Place, groups: Promise<FireGroup[]>, large: boolean) {
  const part = (name: string) => section.querySelector<HTMLElement>(`[data-${name}]`)!;
  const more = part("more");
  let fires: PlaceFire[] | undefined;
  let time: Time = times[0], all = false;
  function show() {
    if (!fires) return;
    const { words, days } = markTime(time);
    const seen = fires.filter(fire => fire.last >= Date.parse(areas.version.snapshot.map_as_of) - days * 86_400_000);
    part("total").textContent = !seen.length ? `None seen in the ${words}. A low number never means there is no fire.`
      : `${formatCount(seen.length)} last seen in the ${words}. The number is all hotspots of that fire in 7 days.`
        + (time.key === "season" ? " This list does not reach back to the start of the season." : "");
    part("rows").replaceChildren(...seen.length ? [linkTable("Possible fires", ["Last seen (IST)", "Approximate position", "Hotspots"],
      (all ? seen : seen.slice(0, firstRows)).map(fire => {
        const when = shortTime(new Date(fire.last)), where = nearPosition(fire.position);
        return {
          label: when, detail: fire.large ? "Large" : fire.again ? "Seen more than once" : undefined, spoken: where,
          href: fire.event && dossierEnabled ? firePageHref(fire.event, { window: time.key, state: state.lgd_code, district: place.lgd_code, large }) : `${pageHref("map")}?window=7d&hotspot=${encodeURIComponent(fire.id)}`,
          cells: [where, fire.hotspots],
        };
      }), [2])] : []);
    more.hidden = all || seen.length <= firstRows;
    more.textContent = `See all ${formatCount(seen.length)} possible fires`;
    const allFires = part("all-fires") as HTMLAnchorElement;
    allFires.hidden = !dossierEnabled;
    allFires.href = numbersHref(pageHref("dossier"), { state: state.lgd_code, district: place.lgd_code, window: time.key, large });
  }
  more.addEventListener("click", () => {
    all = true;
    show();
    part("rows").querySelectorAll("a")[firstRows]?.focus();
  });
  section.hidden = false;
  let tries = 0;
  const ready = loadPanel(section, "here", async () => {
    const [marks, listed] = await Promise.all([tries++ ? areas.version.fireGroups("groups") : groups,
      dossierEnabled ? trackedFires(endpoint, "listing").catch(() => []) : []]);
    fires = placeFires(marks, seenAgain(marks, listed),
      group => group.state_lgd_code === state.lgd_code && group.district_lgd_code === place.lgd_code);
    show();
  });
  return { ready, show: (next: Time) => { time = next; all = false; show(); } };
}

/** List the fires of a state seen more than once. A state without one in the last seven days has no list. */
function showFires(section: HTMLElement, endpoint: string, areas: Areas, place: Place, large: boolean) {
  const part = (name: string) => section.querySelector<HTMLElement>(`[data-${name}]`)!;
  const fill = pages(section, 10);
  let fires: SeenAgain[] | undefined;
  let time: Time = times[0];
  function show() {
    if (!fires) return;
    const { words } = markTime(time);
    const seen = seenSince(fires, Date.parse(areas.version.snapshot.map_as_of), time);
    part("total").textContent = !seen.length ? `None in the ${words}. A low number never means there is no fire.`
      : `${formatCount(seen.length)} possible ${seen.length === 1 ? "fire" : "fires"} in forest or tree cover, last seen in the ${words}. The number is hotspots.`
        + (time.key === "season" ? " This list does not reach back to the start of the season." : "");
    fill(seen.map(fire => ({
      label: displayPlace(fire.districtName ?? place.name),
      detail: `${fire.large ? "Large, last" : "Last"} seen ${ago(new Date(fire.last).toISOString())}`,
      href: firePageHref(fire.id, { window: time.key, state: place.lgd_code, large }), count: fire.hotspots,
    })));
    const allFires = part("all-fires") as HTMLAnchorElement;
    allFires.href = numbersHref(pageHref("dossier"), { window: time.key, state: place.lgd_code, large });
    allFires.textContent = "See all on Fires";
  }
  void loadPanel(section, "again", async () => {
    try {
      const [groups, listed] = await Promise.all([areas.version.fireGroups("groups"), trackedFires(endpoint, "listing")]);
      fires = seenAgain(groups, listed).filter(fire => fire.state === place.lgd_code);
      section.hidden = !seenSince(fires, Date.parse(areas.version.snapshot.map_as_of), times[1]).length;
      show();
    } catch (error) {
      section.hidden = false;
      throw error;
    }
  });
  return (next: Time) => { time = next; show(); };
}

/** Read the forecast at the point where the map writes the name of the district. */
async function districtForecast({ version }: Areas, code: string) {
  const { labels } = await version.indiaMap();
  const response = await patientFetch(labels);
  if (!response.ok) throw new Error("Names are unavailable");
  const middle = (await response.json() as Labels).districts.find(([id]) => String(id) === code);
  return middle ? version.forecastAt(middle[2], middle[3]) : null;
}

export function placeBoard(board: HTMLElement, endpoint: string) {
  const query = new URLSearchParams(location.search);
  const hashPlace = new URLSearchParams(location.hash.slice(1)).get("place");
  const path = board.dataset.path || query.get("place") || query.get("districts") || hashPlace;
  const largeMode = query.get("large") === "1";
  const legacy = query.get("state");
  const part = (name: string) => board.querySelector<HTMLElement>(`[data-${name}]`)!;
  if (!board.dataset.path) part("name").textContent = stateNames.find(name => name === legacy) ?? "Place";
  board.hidden = false;
  keepMonthRoom(board);
  void loadPanel(board, "place", async content => {
    const links = preparePlaceLinks();
    const { areas, files: found } = await openPage(endpoint, "place", async (_, opened) => {
      const all = await opened;
      if (isPlaceKey(path)) {
        const place = await placeByCode(all, path);
        const state = place && all.index.states.find(item => item.lgd_code === (place.state_lgd_code ?? place.lgd_code));
        if (place && state) return { place, state, summary: await all.summary(place) };
      }
      const place = await findPlace(all, path, legacy);
      return place && { ...place, summary: await all.summary(place.place) };
    });
    if (found === undefined) throw new Error("The numbers did not load");
    const past = openMonths(areas.version).catch(() => null);
    await links;
    if (!found) {
      part("missing").hidden = false;
      return;
    }
    const { place, state, summary } = found;
    if (hashPlace) {
      const url = new URL(location.href);
      if (!board.dataset.path && !query.has("place")) url.searchParams.set("place", areaPath(place) ?? "");
      url.hash = "";
      history.replaceState(history.state, "", url);
    }
    const isDistrict = Boolean(place.state_lgd_code);
    const name = displayPlace(place.name);
    part("name").textContent = name;
    document.title = `${name} | Open FIMRA`;
    const back = board.querySelector<HTMLAnchorElement>("[data-back]")!;
    const above = back.href = isDistrict ? placeHref(state) : pageHref("places");
    back.querySelector("span")!.textContent = isDistrict ? displayPlace(state.name) : "States";
    showCutoff(part("cutoff"), areas.index.as_of);
    saveButton(board.querySelector<HTMLButtonElement>("[data-save]")!, areas, place);

    const days = dailySeries(summary, areas);
    const markDays = drawDays(part("days"), days);
    peakDay(part("peak"), days);
    dayNumbers(part("day-numbers"), days);
    drawBig(part("season-count"), formatCount(summary.periods.season_to_date.map_detections));
    const directory = dossierEnabled ? largeDirectory(areas.index.states).catch(() => null) : undefined;
    const reading = areas.version.fireGroups("groups");
    let groups: FireGroup[] = [];
    let showLine = () => {};
    void reading.then(found => { groups = found; showLine(); }, () => { /* The count is complete without it. */ });
    const updateDistricts = isDistrict ? null : await showDistricts(part("districts"), areas, state, summary, directory, largeMode);
    const firesHere = isDistrict ? showFiresHere(part("fires-here"), endpoint, areas, place, state, reading, largeMode) : null;
    const map = board.querySelector<HTMLAnchorElement>("[data-map]")!;
    const code = place.lgd_code;
    const official = ask(board, "official", async () => {
      const [items, districts] = await Promise.all([areas.version.officialAlerts("alerts"), areas.districts(state)]);
      const section = part("official");
      showOfficial(section, alertsFor(items, place), districts);
      if (!section.hidden && location.hash === "#official") {
        section.querySelector("details")!.open = true;
        void shown.then(() => section.scrollIntoView());
      }
      return section;
    });
    // These stand above other parts of the page, so give them a moment before the page shows.
    const shown = Promise.race([Promise.allSettled([official, reading, firesHere?.ready]), new Promise(resolve => setTimeout(resolve, 2000))]);
    if (isDistrict) void ask(board, "forecast", () => readForecast(board, () => districtForecast(areas, code)));
    const updateFires = dossierEnabled && !isDistrict ? showFires(part("fires"), endpoint, areas, place, largeMode) : undefined;
    const live = part("live"), source = sourceLine(part("cutoff"));
    const [months] = await Promise.all([past, shown]);
    const archive = months && monthView(part("month-view"), { areas, months, place, large: largeMode });
    const mapPlace = { state: state.lgd_code, district: isDistrict ? place.lgd_code : undefined, large: largeMode };
    let chosen: Time = times[0];
    let foundFires: Awaited<ReturnType<typeof largeDirectory>> | null | undefined;
    function showLargeCount() {
      const count = foundFires ? inWindow(foundFires, chosen).filter(fire => inFirePlace(fire, place)).length : undefined;
      const tile = part("large").parentElement!;
      tile.hidden = !dossierEnabled;
      drawBig(part("large"), count === undefined ? "—" : formatCount(count));
      part("large-retry").hidden = foundFires !== null;
      part("large-window").textContent = foundFires === null ? "Count unavailable" : chosen.key === "season" ? "This season" : `Last ${chosen.label}`;
    }
    void directory?.then(fires => { foundFires = fires; showLargeCount(); });
    part("large-retry").addEventListener("click", async event => {
      const button = event.currentTarget as HTMLButtonElement;
      button.disabled = true;
      foundFires = await largeDirectory(areas.index.states, true).catch(() => null);
      button.disabled = false;
      updateDistricts?.setDirectory(foundFires);
      showLargeCount();
    });
    part("observations").hidden = false;
    delete part("times-room").dataset.waiting;
    timeChoice(board, time => {
      chosen = time;
      archive?.hide();
      live.hidden = false;
      source.today();
      const { map_detections: tree, all_land_detections: all } = summary.periods[time.period];
      back.href = numbersHref(above, { window: time.key, large: largeMode });
      showLargeCount();
      drawBig(part("count"), formatCount(tree));
      showLine = () => showSteady(part("steady-line"), groups, time, tree, place);
      showLine();
      part("unit").textContent = `${tree === 1 ? "hotspot" : "hotspots"} in forest or tree cover`;
      part("caution").hidden = tree > 0;
      part("other").textContent = formatCount(all - tree);
      map.href = mapHref({ ...mapPlace, window: time.key });
      markDays(time);
      updateDistricts?.show(time);
      firesHere?.show(time);
      updateFires?.(time);
    }, { months, show: month => {
      back.href = numbersHref(above, { window: month, large: largeMode });
      live.hidden = true;
      void source.month(months!, month);
      void archive!.show(month);
    } });

    void loadPanel(content, "months", async section => {
      const seasons = orderedSeasons(await areas.seasons());
      const counts = await Promise.all(seasons.slice(0, 3).map(async national => ({ national, bins: await areas.areaSeason(place, national) })));
      drawMonths(section, counts, areas);
      drawWeeks(part("weeks-section"), counts, areas);
      const comparison = counts[0]?.bins.comparison;
      const line = part("comparison");
      if (comparison && counts[0].national.coverage.comparison.matched_days) {
        showComparison(line, comparison.viirs_map_detections, comparison.previous_viirs_map_detections);
      } else line.hidden = true;
    });
  });
}
