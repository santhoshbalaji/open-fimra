import { pageHref } from "../lib/pages";
import { openPage, collect, displayPlace, placeHref, preparePlaceLinks, type Place } from "../lib/portal/areas";
import { loadPanel } from "../lib/portal/panels";
import { matchesName } from "../lib/portal/names";
import { formatCount } from "../lib/numbers";
import { mapHref, numbersHref } from "./number-links";
import { findPlaces } from "../lib/place-search";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import { monthName, openMonths, type MonthSummary } from "../lib/fire-map/months";
import { pastSeasons, seasonCounts, seasonCoverageNote } from "../lib/fire-map/archive-seasons";
import { myPlaces, readMine } from "./my-places";
import { choice, drawBig, fillPlaces, timeChoice } from "./draw";
import { largeDirectory } from "./large-directory";
import { inFirePlace, inWindow } from "./fire-list";
import { linkTable, type LinkRow } from "./rows";
import { markTime, seenAgain, seenSince, type SeenAgain } from "./seen-again";
import { times, type Time } from "./times";
import { showCutoff } from "./cutoff";
import { keepMonthRoom, sourceLine } from "./month";
import { formatRate, hotspotRate, rateLabel, stateComparisonAvailable } from "./state-rates";

import { firstStates as firstRows, periodFacts, rankStates, statePeriodCount, validateStates, type StateCounts } from "./facts";

export function statesBoard(board: HTMLElement, endpoint: string) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  // Saved places are known at once, so their rows keep their room while the numbers load.
  let pending = myPlaces().length > 0;
  const mineSection = part("mine"), room = part("mine-rows"), opener = part("mine-open");
  part("mine-none").hidden = pending;
  mineSection.hidden = !pending;
  opener.hidden = pending;
  room.style.minBlockSize = `${myPlaces().length * 4}rem`;
  opener.addEventListener("click", () => {
    mineSection.hidden = !mineSection.hidden;
    opener.setAttribute("aria-expanded", String(!mineSection.hidden));
    if (!mineSection.hidden) mineSection.querySelector("h2")!.focus();
  });
  part("mine-add").addEventListener("click", () =>
    document.querySelector<HTMLButtonElement>("[data-site-search] .search-field")?.click());

  keepMonthRoom(board);
  void loadPanel(board, "states", async () => {
    const links = preparePlaceLinks();
    const { areas, files } = await openPage(endpoint, "states", (version, opened) =>
      Promise.all([version.stateDirectory<StateCounts>(), opened.then(({ india }) => india())]));
    if (!files) throw new Error("The numbers did not load");
    const past = openMonths(areas.version).catch(() => null);
    const [rawCounts, india] = files;
    await links;
    const counts = validateStates(rawCounts, areas);
    const cutoff = Date.parse(areas.version.snapshot.map_as_of);
    const list = part("rows"), find = part<HTMLInputElement>("find"), more = part("more");
    const map = part<HTMLAnchorElement>("map");
    const comparison = stateComparisonAvailable(areas.version.snapshot);
    if (comparison) board.querySelector(".page-top")!.after(part("archive"));
    const ranked = part("ranked"), metric = part("metric");
    const treeCover: Record<string, number | undefined> = JSON.parse(ranked.dataset.treeCover!);
    const indiaCover = Object.values(treeCover).reduce<number>((sum, area) => sum + (area ?? 0), 0);
    const largeMode = new URLSearchParams(location.search).get("large") === "1";
    const hasLarge = () => !season && Boolean(month || dossierEnabled);
    let time: Time = times[0], all = false;
    let month: MonthSummary | undefined;
    let season: Awaited<ReturnType<typeof seasonCounts>> | undefined;
    let archiveKey = "", archiveTurn = 0, archiveReady = true;
    const seasonState = part("season-state"), retry = part("season-retry");
    const chosenRate = () => new URLSearchParams(location.search).get("by") === "rate";
    const activeRate = () => !metric.hidden && chosenRate();
    let mine: Awaited<ReturnType<typeof readMine>> = [];
    let parks: Awaited<ReturnType<typeof import("./saved-parks")["readSavedParks"]>> = [];
    let savedRows: typeof import("./saved-parks")["savedParkRows"] | undefined;
    const parksLink = part<HTMLAnchorElement>("parks-link");
    parksLink.hidden = !areas.version.snapshot.parks;
    const mineParks = () => savedRows?.(parks, archiveKey || time.key) ?? [];
    let again: SeenAgain[] = [];
    let directory: Awaited<ReturnType<typeof largeDirectory>> | null | undefined;
    const link = (place: Place) => numbersHref(placeHref(place), {
      window: season && place.state_lgd_code ? undefined : archiveKey || time.key, large: largeMode,
    });
    const inMonth = (place: Place) => month!.states.find(([code]) => code === place.lgd_code);
    const largeOf = () => {
      if (season) return () => [];
      if (month) return (place?: Place) => [!place ? month!.no_state[2] : place.state_lgd_code ? largeIn.get(place) ?? "" : inMonth(place)?.[3] ?? (comparison ? null : 0)];
      const fires = directory && inWindow(directory, time);
      return (place?: Place) => dossierEnabled ? [fires
        ? fires.filter(fire => place ? inFirePlace(fire, place) : !fire.state).length : directory === null ? null : ""] : [];
    };

    /** The large fires of a district in the chosen month. */
    const largeIn = new WeakMap<Place, number | null>();
    /** Read a count of the chosen time. Null means that it is not available. */
    async function countOf(place: Place): Promise<number | null> {
      if (season) return place.state_lgd_code ? null : season.states.get(place.lgd_code) ?? null;
      if (!month) return areas.summary(place).then(({ periods }) => periods[time.period].map_detections, () => null);
      return months!.numbers(month.month, place).then(found => { largeIn.set(place, found.largeFires); return found.hotspots; },
        () => { largeIn.set(place, null); return null; });
    }

    let mineTurn = 0;
    async function showArchiveMine() {
      const current = ++mineTurn;
      const rows = await collect(mine, async ({ place }) => ({ label: displayPlace(place.name), href: link(place), count: await countOf(place),
        detail: place.state_lgd_code ? displayPlace(areas.index.states.find(item => item.lgd_code === place.state_lgd_code)?.name ?? "") : undefined }));
      if (current === mineTurn) fillPlaces(room, [...rows.filter(row => season || row.count !== null), ...mineParks()], false);
    }

    function showMine() {
      mineTurn++;
      if (!archiveReady) {
        room.replaceChildren();
        return;
      }
      if (archiveKey) {
        void showArchiveMine();
        part("mine-none").hidden = mine.length > 0 || parks.length > 0 || pending;
        return;
      }
      const seen = seenSince(again, cutoff, time);
      fillPlaces(room, [...mine.map(({ place, summary }) => {
        const state = place.state_lgd_code && areas.index.states.find(item => item.lgd_code === place.state_lgd_code);
        const fires = seen.filter(fire => (state ? fire.district : fire.state) === place.lgd_code).length;
        return { label: displayPlace(place.name), href: link(place), count: summary.periods[time.period].map_detections,
          detail: [state && displayPlace(state.name), fires && `${fires} possible fire${fires === 1 ? "" : "s"} seen more than once${time.key === "season" ? ` in the ${markTime(time).words}` : ""}`].filter(Boolean).join(" · ") };
      }), ...mineParks()], false);
      part("mine-none").hidden = mine.length > 0 || parks.length > 0 || pending;
    }

    function stateCount(place: Place, values: readonly number[]) {
      if (season) return season.states.get(place.lgd_code) ?? null;
      if (month) return inMonth(place)?.[1] ?? (comparison ? null : 0);
      return statePeriodCount(counts, time.period, values);
    }
    const nationalCount = () => season?.hotspots ?? month?.hotspots ?? periodFacts(india, time.period).tree;
    function knownCount() {
      if (season) return season.known;
      if (month) return month.hotspots - month.no_state[0];
      return counts.rows.reduce((sum, [, ...values]) => sum + statePeriodCount(counts, time.period, values), 0);
    }
    function draw(rows: readonly LinkRow[], heading: string, rates = false) {
      const columns = rates ? [heading, rateLabel, "Hotspots"] : [heading, "Hotspots", ...hasLarge() ? ["Large possible fires"] : []];
      list.toggleAttribute("data-rate-view", rates);
      const table = rows.length ? linkTable(heading, columns, rows, [1, 2], rates ? formatRate : undefined) : null;
      if (rates) table?.querySelector("thead .numeric-cell")?.setAttribute("aria-sort", "descending");
      list.replaceChildren(...table ? [table] : []);
      part("none").hidden = rows.length > 0;
    }
    function showStates() {
      const large = largeOf();
      const national = nationalCount();
      // A few hotspots lie where the boundaries name no state. India counts them.
      const { rows, most, unknown } = rankStates(counts, national, stateCount);
      const unnamed = season?.unknown ?? (comparison ? month?.no_state[0] : undefined) ?? unknown;
      const rates = activeRate();
      const ordered = rows.map(({ place, count }) => {
        const area = treeCover[place.lgd_code];
        return { place, count, area, rate: rates ? hotspotRate(count, area) : null };
      });
      if (rates) ordered.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
      const peak = Math.max(1, ordered[0]?.rate ?? 0);
      const shown: LinkRow[] = (all ? ordered : ordered.slice(0, firstRows)).map(({ place, count, area, rate }) => ({
        label: displayPlace(place.name), href: link(place),
        detail: rates ? area === undefined ? "Tree cover unavailable" : `${formatCount(Math.round(area))} sq km tree cover` : undefined,
        compactPrefix: rates && count !== null ? `${formatCount(count)} hotspots · ` : undefined,
        cells: rates ? [rate ?? "–", count] : [count, ...large(place)],
        share: rates ? (rate ?? 0) / peak : (count ?? 0) / most,
      }));
      if (unnamed > 0 && (!rates || all || rows.length <= firstRows)) shown.push({
        label: "State not known", detail: rates ? "Shown in India’s Hotspots total" : "Counted for India only",
        compactPrefix: rates ? `${formatCount(unnamed)} hotspots · ` : undefined,
        cells: rates ? ["–", unnamed] : [unnamed, ...large()], share: rates ? undefined : unnamed / most,
      });
      draw(shown, "State or territory", rates);
      part("ranked-title").textContent = "States and territories";
      more.hidden = all || rows.length <= firstRows;
      more.textContent = `See all ${rows.length} states and territories`;
    }

    let turn = 0;
    const showMetric = choice(metric, value => {
      const url = new URL(location.href);
      if (value === "rate") url.searchParams.set("by", "rate"); else url.searchParams.delete("by");
      if (url.href !== location.href) history.pushState(history.state, "", url);
      void search();
    });
    /** One search for states and districts. A single letter finds states only. */
    async function search() {
      const current = ++turn, query = find.value.trim();
      metric.hidden = !comparison || !archiveReady || Boolean(query) || !(archiveKey || time.key === "season");
      showMetric(chosenRate() ? "rate" : "hotspots");
      const rates = activeRate();
      part("rate-tile").hidden = !rates;
      part("rate-note").hidden = !rates;
      part("hotspot-note").hidden = rates;
      part("count-scope").hidden = !rates;
      part("large").parentElement!.hidden = rates || !hasLarge() || !archiveReady;
      if (!archiveReady) return;
      const national = nationalCount();
      const shownCount = rates ? knownCount() : national;
      showCount(shownCount, comparison && !archiveKey && time.key === "season", rates && national > 0);
      if (rates) {
        const rate = hotspotRate(shownCount, indiaCover);
        drawBig(part("india-rate"), rate === null ? "–" : formatRate(rate));
        part("india-cover").textContent = `India · ${formatCount(Math.round(indiaCover))} sq km of tree cover`;
      }
      if (!query) return showStates();
      const states = counts!.rows.filter(([place]) => matchesName(query, place.name, place.lgd_code)).map(([place]) => ({ place, called: "" }));
      const found = await findPlaces(areas, query).catch(() => null) ?? states;
      if (current !== turn) return;
      const values = new Map<Place, number | null>();
      const show = () => {
        const large = largeOf();
        draw(found.map(({ place, called }) => ({
          label: displayPlace(place.name), href: link(place),
          detail: [called && `Also called ${called}`, place.state_lgd_code && displayPlace(place.state_name ?? "")].filter(Boolean).join(" · ") || undefined,
          cells: [values.has(place) ? values.get(place)! : "", ...large(place)],
        })), "State or district");
        part("ranked-title").textContent = "States and districts";
        more.hidden = true;
      };
      for (const { place } of found) {
        const known = !place.state_lgd_code && counts!.rows.find(([state]) => state.lgd_code === place.lgd_code);
        if (known) values.set(place, stateCount(place, known.slice(1) as number[]));
      }
      show();
      await collect(found.filter(({ place }) => !values.has(place)), async ({ place }) => {
        values.set(place, await countOf(place));
      });
      if (current === turn) show();
    }
    addEventListener("popstate", () => {
      if (location.hash.slice(1) === (archiveKey || (time.key === "24h" ? "" : time.key))) void search();
    });
    let typing: ReturnType<typeof setTimeout>;
    find.addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(() => void search(), 150); });
    more.addEventListener("click", () => {
      all = true;
      showStates();
      list.querySelectorAll("a")[firstRows]?.focus();
    });

    const reading = dossierEnabled
      ? largeDirectory(areas.index.states).then(found => { directory = found; }, () => { directory = null; }) : undefined;
    // The count of large fires widens the table a little, so give it a moment.
    await Promise.race([reading, new Promise(resolve => setTimeout(resolve, 1500))]);
    const months = await past;
    const seasons = comparison ? pastSeasons(months?.rows ?? [], areas.index.current_season) : [];
    showCutoff(part("cutoff"), areas.index.as_of);
    const source = sourceLine(part("cutoff"));
    function showLarge(count: number | null | undefined) {
      drawBig(part("large"), typeof count === "number" ? formatCount(count) : "—");
    }
    function showCount(count: number, soFar: boolean, known: boolean) {
      drawBig(part("count"), formatCount(count));
      part("unit").textContent = `${count === 1 ? "hotspot" : "hotspots"} in forest or tree cover${soFar ? " so far" : ""}`;
      const zero = part("states-zero");
      zero.hidden = !comparison || count > 0;
      if (!zero.hidden) zero.textContent = `No hotspots ${known ? "with a known state or territory " : ""}seen ${!archiveKey && time.key === "24h" ? "in the last 24 hours" : "in this time"}. Satellites pass a few times a day, and clouds can hide a fire. This does not mean there is no fire.`;
    }
    function showMap(key: string, archivedSeason = false) {
      map.hidden = false;
      map.href = mapHref({ window: key, large: largeMode });
      map.textContent = archivedSeason ? `See ${monthName(key)} on the map` : "See on the map";
      part<HTMLAnchorElement>("back").href = archivedSeason ? mapHref() : map.href;
    }
    let firstArchive: Promise<void> | undefined;
    timeChoice(board, next => {
      time = next;
      archiveKey = "";
      archiveTurn++;
      archiveReady = true;
      season = month = undefined;
      source.today();
      seasonState.hidden = retry.hidden = true;
      showLarge(directory && inWindow(directory, time).length);
      showMap(time.key);
      parksLink.href = numbersHref(pageHref("parks"), { window: time.key });
      void search();
      showMine();
    }, { months, seasons, remember: comparison, show: key => { const shown = showArchive(key); firstArchive ??= shown; } });
    async function showArchive(key: string) {
      const current = ++archiveTurn;
      const archivedSeason = seasons.find(({ key: value }) => value === key);
      archiveKey = key;
      parksLink.href = numbersHref(pageHref("parks"), { window: key });
      archiveReady = false;
      season = month = undefined;
      list.replaceChildren();
      more.hidden = part("none").hidden = map.hidden = retry.hidden = part("states-zero").hidden = true;
      part("count").textContent = "–";
      part("unit").textContent = "hotspots in forest or tree cover";
      seasonState.textContent = archivedSeason ? "Loading the past season…" : "Loading the month…";
      seasonState.hidden = false;
      part<HTMLAnchorElement>("back").href = mapHref();
      void search();
      showMine();
      if (archivedSeason) source.today(); else void source.month(months!, key);
      try {
        if (archivedSeason) {
          const found = await seasonCounts(archivedSeason, months!.month);
          if (current !== archiveTurn) return;
          season = found;
          showMap(found.busiest(), true);
        } else {
          const found = await months!.month(key);
          if (current !== archiveTurn) return;
          month = found;
          showLarge(month.large_fires);
          showMap(key);
        }
        archiveReady = true;
        const note = archivedSeason ? seasonCoverageNote(archivedSeason) : "";
        seasonState.hidden = !note;
        seasonState.textContent = note;
        void search();
        showMine();
      } catch {
        if (current !== archiveTurn) return;
        seasonState.textContent = archivedSeason ? "Couldn’t load this past season." : "Couldn’t load this month.";
        retry.hidden = false;
      }
    }
    retry.addEventListener("click", () => void showArchive(archiveKey));
    await firstArchive;
    delete part("times-room").dataset.waiting;
    void reading?.then(() => {
      if (!archiveKey) showLarge(directory && inWindow(directory, time).length);
      return search();
    });

    if (myPlaces().length) {
      const trouble = part("mine-trouble");
      const readFires = async () => {
        trouble.hidden = true;
        try {
          const [groups, listed] = await Promise.all([areas.version.fireGroups("groups"), trackedFires(endpoint)]);
          again = seenAgain(groups, listed);
          showMine();
        } catch {
          trouble.hidden = false;
        }
      };
      part("mine-retry").addEventListener("click", () => void readFires());
      if (areas.version.snapshot.parks && myPlaces().some(key => key.startsWith("park:"))) {
        void import("./saved-parks").then(async tools => {
          parks = await tools.readSavedParks(areas.version);
          savedRows = tools.savedParkRows;
          showMine();
        }).catch(() => { part("mine-none").textContent = "Couldn’t load saved parks. Reload the page to try again."; });
      }
      void readMine(areas).then(found => {
        mine = found;
        pending = false;
        room.style.minBlockSize = "";
        showMine();
        if (dossierEnabled) void readFires();
      }).catch(() => {
        room.style.minBlockSize = "";
        const none = part("mine-none");
        none.textContent = "Couldn’t load your places. Reload the page to try again.";
        none.hidden = mine.length > 0;
      });
    }
    delete part("state-finder").dataset.waiting;
    delete more.dataset.waiting;
  });
}
