import { openParks, parkArchive, parkCounts, type ParkIndex } from "../lib/fire-map/parks";
import { pageHref } from "../lib/pages";
import { collect, displayPlace, pageAreas, type Place } from "../lib/portal/areas";
import type { ParkEntry } from "../lib/portal/build-parks";
import { timeLabel } from "../lib/timestamps";
import { matchesName } from "../lib/portal/names";
import { ask } from "./again";
import { fillPlaces, timeChoice } from "./draw";
import { parkDetail, parkHref } from "./park-words";
import { linkTable, type LinkRow } from "./rows";

export const parkListColumns = ["Park or tiger reserve", "Inside park", "Up to 10 km around"];
export function parkListRows(index: ParkIndex, entries: ParkEntry[], states: Place[], window: string, built?: ReadonlySet<string>): LinkRow[] {
  const counts = entries.map(({ park, numbers }) => ({ park, counts: parkCounts(index, numbers, window) }));
  counts.sort((a, b) => (b.counts[0] ?? -1) - (a.counts[0] ?? -1) || a.park.name.localeCompare(b.park.name, "en-IN"));
  const max = Math.max(1, counts[0]?.counts[0] ?? 0);
  return counts.map(({ park, counts: [inside, around] }) => ({
    label: park.name, detail: parkDetail(park, states), href: parkHref(park.slug, window, built?.has(park.slug) ?? true),
    cells: [inside, around], share: inside === null ? undefined : inside / max,
  }));
}

export function parkList(board: HTMLElement) {
  const part = <T extends HTMLElement = HTMLElement>(key: string) => board.querySelector<T>(`[data-${key}]`)!;
  let built: { index: ParkIndex; entries: ParkEntry[]; states: Place[] } | null = JSON.parse(board.dataset.parkList!);
  const staticParks = new Set(built?.entries.map(({ park }) => park.slug));
  const find = part<HTMLInputElement>("park-find"), filter = part<HTMLSelectElement>("park-state");
  const keeper = part("park-mine"), showMine = part("park-show-mine");
  let saved: Awaited<ReturnType<typeof import("./saved-parks")["readSavedParks"]>> = [];
  let savedRows: typeof import("./saved-parks")["savedParkRows"] | undefined;
  let window = "24h";
  const text = part("park-none"), loading = part("park-loading"), rows = part("park-list-rows");
  showMine.onclick = () => {
    keeper.hidden = !keeper.hidden;
    showMine.setAttribute("aria-expanded", String(!keeper.hidden));
    if (!keeper.hidden) keeper.querySelector("h2")!.focus();
  };
  function draw() {
    if (!built) return;
    const { index, entries, states } = built;
    const matching = entries.filter(({ park }) => (!filter.value || park.states.includes(filter.value)) &&
      (!find.value.trim() || [park.name, ...park.aliases].some(name => matchesName(find.value, name))));
    rows.replaceChildren(...matching.length ? [linkTable("Hotspots in and around parks", parkListColumns,
      parkListRows(index, matching, states, window, staticParks), [1, 2])] : []);
    text.hidden = Boolean(matching.length);
    part<HTMLAnchorElement>("back").href = pageHref("places") + (window === "24h" ? "" : "#" + window);
    if (savedRows) {
      fillPlaces(part("park-saved"), savedRows(saved, window), false);
      part("park-mine-none").hidden = Boolean(saved.length);
    }
  }
  function filtersFromAddress() {
    const params = new URLSearchParams(location.search);
    find.value = params.get("q") ?? "";
    filter.value = params.get("state") ?? "";
    draw();
  }
  function filterChanged(push: boolean) {
    const url = new URL(location.href);
    for (const [key, value] of [["q", find.value.trim()], ["state", filter.value]]) {
      if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
    }
    if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
    draw();
  }
  find.addEventListener("input", () => filterChanged(false));
  filter.addEventListener("change", () => filterChanged(true));
  addEventListener("popstate", filtersFromAddress);
  const showWindow = (key: string) => { window = key; draw(); };
  const useTime = (index: ParkIndex) => timeChoice(board, time => showWindow(time.key),
    { ...parkArchive(index), remember: true, showUnavailable: true, show: showWindow });
  let time = built ? useTime(built.index) : undefined;
  if (built) delete part("times-room").dataset.waiting;
  filtersFromAddress();
  if (!board.dataset.endpoint) return;
  void ask(board, "parks", async () => {
    loading.hidden = Boolean(built);
    try {
      const areas = await pageAreas(board.dataset.endpoint!);
      const catalogue = await openParks(areas.version);
      if (!catalogue?.parks.length) {
        if (!built) throw new Error("Parks unavailable");
        return;
      }
      const states = areas.index.states;
      const known = new Map(built?.entries.map(entry => [entry.park.file, entry.numbers]));
      const entries = await collect(catalogue.parks, async park => ({
        park, numbers: known.get(park.file) ?? await catalogue.read(park).catch(() => undefined),
      }));
      built = { index: catalogue.index, entries, states };
      part("cutoff").textContent = `Data as of ${timeLabel(catalogue.index.as_of)}`;
      filter.replaceChildren(new Option("All states", ""), ...states.filter(state =>
        entries.some(({ park }) => park.states.includes(state.lgd_code))).sort((a, b) => a.name.localeCompare(b.name, "en-IN"))
        .map(state => new Option(displayPlace(state.name), state.lgd_code)));
      find.disabled = filter.disabled = false;
      if (!time) time = useTime(built.index);
      else time.setArchive(parkArchive(built.index));
      part("times-room").removeAttribute("data-waiting");
      filtersFromAddress();
      const { readSavedParks, savedParkRows } = await import("./saved-parks");
      saved = await readSavedParks(areas.version);
      savedRows = savedParkRows;
      draw();
      if (entries.some(entry => !entry.numbers)) throw new Error("Some park numbers are unavailable");
      return board;
    } finally {
      loading.hidden = true;
    }
  });
}
