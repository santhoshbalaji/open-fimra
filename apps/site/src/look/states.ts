import { openPage, collect, displayPlace, placeHref, preparePlaceLinks, type Period, type Place } from "../lib/portal/areas";
import { loadPanel } from "../lib/portal/panels";
import { matchesName } from "../lib/portal/names";
import { formatCount } from "../lib/numbers";
import { largeMapHref, pageHref } from "../lib/pages";
import { findPlaces } from "../lib/place-search";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import { openMonths, type MonthSummary } from "../lib/fire-map/months";
import type { FireGroup } from "../lib/fire-map/publication";
import { myPlaces, readMine } from "./my-places";
import { drawBig, fillPlaces, timeChoice } from "./draw";
import { largeFires } from "./place-fires";
import { inFirePlace, inLastDays, largeDirectory } from "./large-directory";
import { linkTable, type LinkRow } from "./rows";
import { markTime, seenAgain, seenSince, type SeenAgain } from "./seen-again";
import { times, type Time } from "./times";
import { showCutoff } from "./cutoff";
import { keepMonthRoom, sourceLine } from "./month";

interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }
const firstRows = 10;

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
    const [counts, india] = files;
    await links;
    if (!counts || counts.schema_version !== 1 || counts.as_of !== areas.index.as_of) throw new Error("Invalid state directory");
    showCutoff(part("cutoff"), areas.index.as_of);
    const cutoff = Date.parse(areas.version.snapshot.map_as_of);
    const list = part("rows"), find = part<HTMLInputElement>("find"), more = part("more");
    const map = part<HTMLAnchorElement>("map");
    let time: Time = times[0], all = false;
    /** A past month in place of the recent times. */
    let month: MonthSummary | undefined;
    let mine: Awaited<ReturnType<typeof readMine>> = [];
    let again: SeenAgain[] = [];
    // Null means that the marks did not load, which is not the same as none.
    let marks: FireGroup[] | null | undefined;
    let directory: Awaited<ReturnType<typeof largeDirectory>> | null | undefined;
    const link = (place: Place) => placeHref(place) + (month ? "#" + month.month : time === times[0] ? "" : "#" + time.key);
    const inMonth = (place: Place) => month!.states.find(([code]) => code === place.lgd_code) ?? [place.lgd_code, 0, 0, 0];
    const largeOf = () => {
      if (month) return (place?: Place) => [!place ? month!.no_state[2] : place.state_lgd_code ? largeIn.get(place) ?? "" : inMonth(place)[3]];
      if (dossierEnabled) {
        const fires = directory && inLastDays(directory, time.days);
        return (place?: Place) => time.key === "season" ? [] : [fires
          ? fires.filter(fire => place ? inFirePlace(fire, place) : !fire.state).length : fires === null ? null : ""];
      }
      const count = (placeOf: (group: FireGroup) => string | undefined) => marks && largeFires(marks, cutoff - time.days * 86_400_000, placeOf);
      const states = count(group => group.state_lgd_code), districts = count(group => `${group.state_lgd_code}-${group.district_lgd_code}`);
      const read = (found: typeof states, key: string | undefined) => marks === undefined ? "" : found ? found.get(key) ?? 0 : null;
      return (place?: Place) => time.key === "season" ? []
        : [place?.state_lgd_code ? read(districts, `${place.state_lgd_code}-${place.lgd_code}`) : read(states, place?.lgd_code)];
    };

    /** The large fires of a district in the chosen month. */
    const largeIn = new WeakMap<Place, number | null>();
    /** Read a count of the chosen time. Null means that it is not available. */
    async function countOf(place: Place): Promise<number | null> {
      if (!month) return areas.summary(place).then(({ periods }) => periods[time.period].map_detections, () => null);
      return months!.numbers(month.month, place).then(found => { largeIn.set(place, found.largeFires); return found.hotspots; },
        () => { largeIn.set(place, null); return null; });
    }

    let mineTurn = 0;
    async function showMonthMine() {
      const current = ++mineTurn;
      const rows = await collect(mine, async ({ place }) => ({ label: displayPlace(place.name), href: link(place), count: await countOf(place),
        detail: place.state_lgd_code ? displayPlace(areas.index.states.find(item => item.lgd_code === place.state_lgd_code)?.name ?? "") : undefined }));
      if (current === mineTurn) fillPlaces(room, rows.flatMap(row => row.count === null ? [] : [{ ...row, count: row.count }]), false);
    }

    function showMine() {
      mineTurn++;
      if (month) {
        void showMonthMine();
        part("mine-none").hidden = mine.length > 0 || pending;
        return;
      }
      const seen = seenSince(again, cutoff, time);
      fillPlaces(room, mine.map(({ place, summary }) => {
        const state = place.state_lgd_code && areas.index.states.find(item => item.lgd_code === place.state_lgd_code);
        const fires = seen.filter(fire => (state ? fire.district : fire.state) === place.lgd_code).length;
        return { label: displayPlace(place.name), href: link(place), count: summary.periods[time.period].map_detections,
          detail: [state && displayPlace(state.name), fires && `${fires} possible fire${fires === 1 ? "" : "s"} seen more than once${time.key === "season" ? ` in the ${markTime(time).words}` : ""}`].filter(Boolean).join(" · ") };
      }), false);
      part("mine-none").hidden = mine.length > 0 || pending;
    }

    const column = () => counts.periods.indexOf(time.period) + 1;
    const stateCount = (place: Place, values: readonly number[]) => month ? inMonth(place)[1] : values[column() - 1];
    function draw(rows: readonly LinkRow[], heading: string) {
      list.replaceChildren(...rows.length ? [linkTable(heading, [heading, "Hotspots", ...!month && time.key === "season" ? [] : ["Large possible fires"]], rows, [1, 2])] : []);
      part("none").hidden = rows.length > 0;
    }
    function showStates() {
      const large = largeOf();
      const rows = counts!.rows.map(([place, ...values]) => ({ place, count: stateCount(place, values) }))
        .sort((a, b) => b.count - a.count || displayPlace(a.place.name).localeCompare(displayPlace(b.place.name)));
      const most = Math.max(1, rows[0]?.count ?? 0);
      // A few hotspots lie where the boundaries name no state. India counts them.
      const unknown = (month ? month.hotspots : india.periods[time.period].map_detections) - rows.reduce((sum, { count }) => sum + count, 0);
      draw([...(all ? rows : rows.slice(0, firstRows)).map(({ place, count }) => ({
        label: displayPlace(place.name), href: link(place), cells: [count, ...large(place)], share: count / most,
      })), ...unknown > 0 ? [{ label: "State not known", detail: "Counted for India only", cells: [unknown, ...large()], share: unknown / most }] : []],
      "State or territory");
      part("ranked-title").textContent = "States and territories";
      more.hidden = all || rows.length <= firstRows;
      more.textContent = `See all ${rows.length} states and territories`;
    }

    let turn = 0;
    /** One search for states and districts. A single letter finds states only. */
    async function search() {
      const current = ++turn, query = find.value.trim();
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
    let typing: ReturnType<typeof setTimeout>;
    find.addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(() => void search(), 150); });
    more.addEventListener("click", () => {
      all = true;
      showStates();
      list.querySelectorAll("a")[firstRows]?.focus();
    });

    const reading = dossierEnabled
      ? largeDirectory(areas.index.states).then(found => { directory = found; }, () => { directory = null; })
      : areas.version.fireGroups("groups").then(found => { marks = found; }, () => { marks = null; });
    // The count of large fires widens the table a little, so give it a moment.
    await Promise.race([reading, new Promise(resolve => setTimeout(resolve, 1500))]);
    const months = await past, source = sourceLine(part("cutoff"));
    delete part("times-room").dataset.waiting;
    const largeNote = part("large-note"), largeWords = [...largeNote.childNodes];
    function showCount(count: number) {
      drawBig(part("count"), formatCount(count));
      part("unit").textContent = `${count === 1 ? "hotspot" : "hotspots"} in forest or tree cover`;
    }
    timeChoice(board, next => {
      time = next;
      month = undefined;
      source.today();
      showCount(india.periods[time.period].map_detections);
      largeNote.replaceChildren(...largeWords);
      largeNote.hidden = time.key !== "season" || !dossierEnabled;
      map.href = pageHref("map") + (time.key === "24h" ? "" : `?window=${time.key}`);
      void search();
      showMine();
    }, { months, show: async key => {
      void source.month(months!, key);
      try {
        const found = await months!.month(key);
        if (document.documentElement.dataset.month !== key) return;
        month = found;
        showCount(month.hotspots);
        const see = document.createElement("a");
        see.dataset.proseLink = "";
        see.href = largeMapHref(key);
        see.textContent = `See the ${formatCount(month.large_fires)} large possible fires`;
        largeNote.replaceChildren(see, " last seen in this month.");
        largeNote.hidden = !month.large_fires || !dossierEnabled;
        map.href = `${pageHref("map")}?window=${key}`;
        void search();
        showMine();
      } catch {
        month = undefined;
        list.replaceChildren();
        more.hidden = true;
        part("count").textContent = "—";
        part("unit").textContent = "This month could not load. Choose it again to try once more.";
      }
    } });
    void reading.then(() => search());

    if (myPlaces().length) {
      const trouble = part("mine-trouble");
      const readFires = async () => {
        trouble.hidden = true;
        try {
          const [groups, listed] = await Promise.all([areas.version.fireGroups("groups"), trackedFires(endpoint, "listing")]);
          again = seenAgain(groups, listed);
          showMine();
        } catch {
          trouble.hidden = false;
        }
      };
      part("mine-retry").addEventListener("click", () => void readFires());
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
    part("names").hidden = true;
  });
}
