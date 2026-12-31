import { ask } from "./again";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import { monthName, openMonths } from "../lib/fire-map/months";
import { pastSeasons, seasonCounts, seasonCoverageNote, type ArchiveSeason } from "../lib/fire-map/archive-seasons";
import { patientFetch } from "../lib/fire-map/patience";
import type { FireGroup } from "../lib/fire-map/publication";
import { formatCount } from "../lib/numbers";
import { firePageHref, pageHref } from "../lib/pages";
import { mapHref, numbersHref } from "./number-links";
import { areaPath, collect, displayPlace, openPage, placeHref, preparePlaceLinks, type Areas, type Place, type Summary } from "../lib/portal/areas";
import { dailySeries } from "../lib/portal/charts";
import { link } from "../lib/portal/dom";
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
import { stateComparisonAvailable } from "./state-rates";
import { markTime, seenAgain, seenSince, type SeenAgain } from "./seen-again";
import { alertsFor, showOfficial } from "./official";
import { drawWeeks } from "./weeks";
import { times, type Time } from "./times";
import {
  allDistrictRanks, districtRanks, firstDistricts, periodFacts, placeSeasonFacts, placeSeasonText,
  seasonDistrictLead, seasonDistrictLinks, seasonHistory, type DistrictCounts,
} from "./facts";
import { placeSearch } from "../lib/seo";
import { placeSummary } from "./place-summary";
import { ago, showCutoff } from "./cutoff";

const firstRows = firstDistricts;

function showDistricts(section: HTMLElement, areas: Areas, state: Place, summary: Summary, districts: Place[], reading: Promise<Awaited<ReturnType<typeof largeDirectory>> | null> | undefined, largeMode: boolean) {
  const list = section.querySelector<HTMLElement>("[data-rows]")!;
  const more = section.querySelector<HTMLButtonElement>("[data-more]")!;
  const none = section.querySelector<HTMLElement>("[data-none]")!;
  let all = section.dataset.publication === areas.version.snapshot.version && section.dataset.districtCounts
    ? JSON.parse(section.dataset.districtCounts) as DistrictCounts : undefined;
  const showAll = section.matches(":target");
  let expanded = showAll && Boolean(all);
  let directory: Awaited<ReturnType<typeof largeDirectory>> | null | undefined;
  let time: Time = times[0];
  function show(next: Time) {
    time = next;
    const ranked = districtRanks(summary, time.period, districts);
    const rows = all ? allDistrictRanks(ranked, districts, all, time.period) : ranked;
    const fires = directory && inWindow(directory, time);
    const table = rows.length ? linkTable("Districts", ["District", "Hotspots", ...dossierEnabled ? ["Large possible fires"] : []],
      rows.map(({ place, count }) => ({
        label: displayPlace(place.name), href: numbersHref(placeHref(place), { window: time.key, large: largeMode }),
        cells: [count, ...dossierEnabled ? [fires
          ? fires.filter(fire => inFirePlace(fire, { ...place, state_lgd_code: state.lgd_code })).length : directory === null ? null : ""] : []],
      })), [1, 2]) : null;
    if (table && !expanded) {
      for (const row of [...table.querySelectorAll<HTMLElement>("tbody tr")].slice(ranked.length)) row.dataset.extraRow = "";
    }
    list.replaceChildren(...table ? [table] : []);
    none.hidden = (expanded ? rows : ranked).length > 0;
    more.hidden = expanded || districts.length <= ranked.length;
    return ranked.length;
  }
  void reading?.then(found => { directory = found; show(time); });
  more.textContent = `See all ${districts.length} districts`;
  delete more.dataset.waiting;
  async function expand(focus: boolean) {
    if (!all) {
      more.disabled = true;
      more.textContent = "Loading districts…";
      try {
        const read = await collect(districts, async place => {
          const summary = await areas.summary(place);
          const counts = Object.fromEntries(times.map(({ period }) => [period, periodFacts(summary, period).tree])) as DistrictCounts[string];
          return [place.lgd_code, counts] as const;
        });
        all = Object.fromEntries(read);
      } catch {
        more.textContent = "Couldn’t load every district. Try again";
        return;
      } finally {
        more.disabled = false;
      }
    }
    expanded = true;
    const firstNew = show(time);
    if (focus) list.querySelectorAll("a")[firstNew]?.focus();
  }
  more.addEventListener("click", () => void expand(true));
  if (showAll && !expanded) void expand(false);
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
      dossierEnabled ? trackedFires(endpoint).catch(() => []) : []]);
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
      const [groups, listed] = await Promise.all([areas.version.fireGroups("groups"), trackedFires(endpoint)]);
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
      async function read(place: Place, state: Place) {
        const [summary, history, districts] = await Promise.all([
          all.summary(place), all.seasons().then(seasons => seasonHistory(all, seasons)),
          place.state_lgd_code ? [] : all.districts(state),
        ]);
        const facts = await placeSeasonFacts(all, place, history);
        return { place, state, summary, districts, history, facts };
      }
      if (isPlaceKey(path)) {
        const place = await placeByCode(all, path);
        const state = place && all.index.states.find(item => item.lgd_code === (place.state_lgd_code ?? place.lgd_code));
        if (place && state) return read(place, state);
      }
      const place = await findPlace(all, path, legacy);
      return place && read(place.place, place.state);
    });
    if (found === undefined) throw new Error("The numbers did not load");
    const past = openMonths(areas.version).catch(() => null);
    await links;
    if (!found) {
      part("missing").hidden = false;
      return;
    }
    const { place, state, summary, districts, history: seasons, facts } = found;
    if (hashPlace) {
      const url = new URL(location.href);
      if (!board.dataset.path && !query.has("place")) url.searchParams.set("place", areaPath(place) ?? "");
      url.hash = "";
      history.replaceState(history.state, "", url);
    }
    const isDistrict = Boolean(place.state_lgd_code);
    const name = displayPlace(place.name);
    part("name").textContent = name;
    const search = placeSearch(state, isDistrict ? place : undefined);
    document.title = search.title;
    if (!board.dataset.path) {
      const href = placeHref(place);
      const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!;
      if (!href.includes("?")) {
        canonical.href = new URL(href, canonical.href).href;
        document.querySelector<HTMLMetaElement>('meta[property="og:url"]')!.content = canonical.href;
      }
      for (const selector of ['meta[property="og:title"]', 'meta[name="twitter:title"]']) {
        document.querySelector<HTMLMetaElement>(selector)!.content = search.title;
      }
      for (const selector of ['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']) {
        document.querySelector<HTMLMetaElement>(selector)!.content = search.description;
      }
    }
    const back = board.querySelector<HTMLAnchorElement>("[data-back]")!;
    const above = back.href = isDistrict ? placeHref(state) : pageHref("places");
    back.querySelector("span")!.textContent = isDistrict ? displayPlace(state.name) : "States";
    saveButton(board.querySelector<HTMLButtonElement>("[data-save]")!, areas, place);

    const directory = dossierEnabled ? largeDirectory(areas.index.states).catch(() => null) : undefined;
    const reading = areas.version.fireGroups("groups");
    let groups: FireGroup[] = [];
    let showLine = () => {};
    void reading.then(found => { groups = found; showLine(); }, () => { /* The count is complete without it. */ });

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
    const live = part("live");
    const [months] = await Promise.all([past, shown]);
    showCutoff(part("cutoff"), areas.index.as_of);
    const source = sourceLine(part("cutoff"));
    const days = dailySeries(summary, areas);
    const markDays = drawDays(part("days"), days);
    peakDay(part("peak"), days);
    dayNumbers(part("day-numbers"), days);
    const season = periodFacts(summary, "season_to_date");
    const summaryLine = board.querySelector<HTMLElement>("[data-place-summary]");
    if (summaryLine) summaryLine.textContent = placeSummary(name, areas.index.as_of, periodFacts(summary, "last_24h").tree, season.tree);
    drawBig(part("season-count"), season.count);
    part("comparison-lead").textContent = facts.matched?.placeLead ?? "";
    part("comparison-tail").textContent = facts.matched?.placeTail ?? "";
    part("comparison").hidden = !facts.matched;
    part("place-season-title").textContent = `This season in ${name}`;
    const seasonText = part("place-season-text");
    seasonText.textContent = placeSeasonText(season, facts);
    const seasonDistricts = seasonDistrictLinks(districtRanks(summary, "season_to_date", districts));
    if (seasonDistricts.length) {
      seasonText.append(seasonDistrictLead(seasonDistricts.filter(({ place }) => place).length), ...seasonDistricts.map(({ text, place }) => {
        if (!place) return text;
        const anchor = link(text, numbersHref(placeHref(place), { window: "season", large: largeMode }));
        anchor.dataset.proseLink = "";
        return anchor;
      }), ".");
    }
    part("place-season").hidden = false;
    const updateDistricts = isDistrict ? null : showDistricts(part("districts"), areas, state, summary, districts, directory, largeMode);
    const archive = months && monthView(part("month-view"), { areas, months, place, large: largeMode });
    const mapPlace = { state: state.lgd_code, district: isDistrict ? place.lgd_code : undefined, large: largeMode };
    const archiveView = board.querySelector<HTMLElement>("[data-season-view]");
    const pastSeasonsHere = !isDistrict && archiveView && stateComparisonAvailable(areas.version.snapshot)
      ? pastSeasons(months?.rows ?? [], areas.index.current_season) : [];
    const seasonLine = part("season-state"), seasonBody = part("season-body"), seasonRetry = part("season-retry");
    let seasonTurn = 0, pastSeason: ArchiveSeason | undefined;
    function hidePastSeason() {
      seasonTurn++;
      if (archiveView) archiveView.hidden = true;
      if (summaryLine) summaryLine.hidden = false;
    }
    async function showPastSeason(selected: ArchiveSeason) {
      const current = ++seasonTurn;
      pastSeason = selected;
      archiveView!.hidden = false;
      if (summaryLine) summaryLine.hidden = true;
      source.today();
      seasonRetry.hidden = seasonBody.hidden = part("season-zero").hidden = true;
      seasonLine.hidden = false;
      seasonLine.textContent = "Loading the past season…";
      try {
        const { states, busiest } = await seasonCounts(selected, months!.month);
        if (current !== seasonTurn) return;
        const count = states.get(code);
        drawBig(part("archived-count"), count === undefined ? "–" : formatCount(count));
        part("archived-unit").textContent = `${count === 1 ? "hotspot" : "hotspots"} in forest or tree cover`;
        const month = busiest(code);
        const anchor = archiveView!.querySelector<HTMLAnchorElement>("[data-archived-map]")!;
        anchor.href = mapHref({ ...mapPlace, window: month });
        anchor.textContent = `See ${monthName(month)} on the map`;
        seasonBody.hidden = false;
        part("season-zero").hidden = count !== 0;
        const note = seasonCoverageNote(selected);
        seasonLine.hidden = !note;
        seasonLine.textContent = note;
      } catch {
        if (current !== seasonTurn) return;
        seasonLine.textContent = "Couldn’t load this past season.";
        seasonRetry.hidden = false;
      }
    }
    seasonRetry?.addEventListener("click", () => void showPastSeason(pastSeason!));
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
    let parkTurn = 0;
    function parksHere(window: string) {
      const turn = ++parkTurn;
      const host = part("parks-here");
      if (!areas.version.snapshot.parks) { host.hidden = true; return; }
      void import("./park-links").then(({ showParksHere }) =>
        showParksHere(host, areas, place, window, () => turn === parkTurn)).catch(() => {});
    }
    timeChoice(board, time => {
      parksHere(time.key);
      chosen = time;
      archive?.hide();
      hidePastSeason();
      live.hidden = false;
      source.today();
      const { tree, count, unit, other } = periodFacts(summary, time.period);
      back.href = numbersHref(above, { window: time.key, large: largeMode });
      showLargeCount();
      drawBig(part("count"), count);
      showLine = () => showSteady(part("steady-line"), groups, time, tree, place);
      showLine();
      part("unit").textContent = unit;
      part("caution").hidden = tree > 0;
      part("other").textContent = other;
      map.href = mapHref({ ...mapPlace, window: time.key });
      markDays(time);
      updateDistricts?.show(time);
      firesHere?.show(time);
      updateFires?.(time);
    }, { months, seasons: pastSeasonsHere, show: key => {
      parksHere(key);
      back.href = numbersHref(above, { window: key, large: largeMode });
      live.hidden = true;
      const season = pastSeasonsHere.find(season => season.key === key);
      if (season) {
        archive?.hide();
        void showPastSeason(season);
      } else {
        hidePastSeason();
        void source.month(months!, key);
        void archive!.show(key);
      }
    } });

    void loadPanel(content, "months", async section => {
      const known = new Map(facts.seasons.map(row => [row.national.start_year, row]));
      const counts = await Promise.all(seasons.chart.map(async national => known.get(national.start_year)
        ?? { national, bins: await areas.areaSeason(place, national) }));
      drawMonths(section, counts, areas);
      drawWeeks(part("weeks-section"), counts, areas);
    });
  });
}
