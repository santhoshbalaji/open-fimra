import { pageAreas, displayPlace, placeHref, preparePlaceLinks, words, type Period, type Place } from "../lib/portal/areas";
import { loadPanel } from "../lib/portal/panels";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import { myPlaces, readMine } from "./my-places";
import { fillPlaces, timeChoice } from "./draw";
import { times, type Time } from "./times";
import { showCutoff } from "./cutoff";

interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }

export function statesBoard(board: HTMLElement, endpoint: string) {
  void loadPanel(board, "states", async content => {
    const areas = await pageAreas(endpoint);
    const [counts] = await Promise.all([areas.version.stateDirectory<StateCounts>(), preparePlaceLinks()]);
    if (!counts || counts.schema_version !== 1 || counts.as_of !== areas.index.as_of) throw new Error("Invalid state directory");
    showCutoff(board.querySelector<HTMLElement>("[data-cutoff]")!, areas.index.as_of);
    const list = content.querySelector<HTMLElement>("[data-rows]")!;
    const find = content.querySelector<HTMLInputElement>("[data-find]")!;
    const none = content.querySelector<HTMLElement>("[data-none]")!;
    let time: Time = times[0];
    let mine: Awaited<ReturnType<typeof readMine>> = [];
    let tracked = new Map<string, number>();
    const link = (place: Place) => placeHref(place) + (time === times[0] ? "" : "#" + time.key);
    function showMine() {
      fillPlaces(board.querySelector<HTMLElement>("[data-mine-rows]")!, mine.map(({ place, summary }) => {
        const state = place.state_lgd_code && areas.index.states.find(item => item.lgd_code === place.state_lgd_code);
        const fires = tracked.get(place.lgd_code);
        return { label: displayPlace(place.name), href: link(place), count: summary.periods[time.period].map_detections,
          detail: [state && displayPlace(state.name), fires && `${fires} tracked fire${fires === 1 ? "" : "s"}`].filter(Boolean).join(" · ") };
      }), false);
      board.querySelector<HTMLElement>("[data-mine-none]")!.hidden = mine.length > 0;
    }
    function show() {
      const column = counts!.periods.indexOf(time.period) + 1;
      const terms = words(find.value);
      const rows = counts!.rows.filter(([place]) => terms.every(term => words(place.name).some(word => word.startsWith(term))))
        .map(([place, ...values]) => ({
          label: displayPlace(place.name), href: link(place), count: values[column - 1],
        })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
      fillPlaces(list, rows);
      none.hidden = rows.length > 0;
    }
    find.addEventListener("input", show);
    timeChoice(content, next => { time = next; show(); showMine(); });
    board.querySelector<HTMLElement>("[data-mine]")!.hidden = false;
    board.querySelector("[data-mine-add]")!.addEventListener("click", () =>
      document.querySelector<HTMLButtonElement>("[data-site-search] .search-field")?.click());
    if (myPlaces().length) {
      void readMine(areas).then(async found => {
        mine = found;
        showMine();
        if (!dossierEnabled) return;
        for (const { state_lgd_code: state, district_lgd_code: district } of await trackedFires(endpoint, "listing")) {
          for (const code of [state, district]) if (code) tracked.set(String(code), (tracked.get(String(code)) ?? 0) + 1);
        }
        showMine();
      }).catch(() => {
        const none = board.querySelector<HTMLElement>("[data-mine-none]")!;
        none.textContent = "Couldn’t load your places. Reload the page to try again.";
        none.hidden = mine.length > 0;
      });
    }
    board.querySelector<HTMLElement>("[data-names]")!.hidden = true;
  });
}
