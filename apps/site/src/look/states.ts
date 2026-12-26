import { pageAreas, displayPlace, placeHref, preparePlaceLinks, words, type Period, type Place } from "../lib/portal/areas";
import { loadPanel } from "../lib/portal/panels";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import { myPlaces, readMine } from "./my-places";
import { fillPlaces, timeChoice } from "./draw";
import { markTime, seenAgain, seenSince, type SeenAgain } from "./seen-again";
import { times, type Time } from "./times";
import { showCutoff } from "./cutoff";

interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }

export function statesBoard(board: HTMLElement, endpoint: string) {
  // Saved places are known at once, so their rows keep their room while the numbers load.
  let pending = myPlaces().length > 0;
  const room = board.querySelector<HTMLElement>("[data-mine-rows]")!;
  board.querySelector<HTMLElement>("[data-mine-none]")!.hidden = pending;
  room.style.minBlockSize = `${myPlaces().length * 4}rem`;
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
    let again: SeenAgain[] = [];
    const link = (place: Place) => placeHref(place) + (time === times[0] ? "" : "#" + time.key);
    function showMine() {
      const seen = seenSince(again, Date.parse(areas.version.snapshot.map_as_of), time);
      fillPlaces(board.querySelector<HTMLElement>("[data-mine-rows]")!, mine.map(({ place, summary }) => {
        const state = place.state_lgd_code && areas.index.states.find(item => item.lgd_code === place.state_lgd_code);
        const fires = seen.filter(fire => (state ? fire.district : fire.state) === place.lgd_code).length;
        return { label: displayPlace(place.name), href: link(place), count: summary.periods[time.period].map_detections,
          detail: [state && displayPlace(state.name), fires && `${fires} possible fire${fires === 1 ? "" : "s"} seen more than once${time.key === "season" ? ` in the ${markTime(time).words}` : ""}`].filter(Boolean).join(" · ") };
      }), false);
      board.querySelector<HTMLElement>("[data-mine-none]")!.hidden = mine.length > 0 || pending;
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
    board.querySelector("[data-mine-add]")!.addEventListener("click", () =>
      document.querySelector<HTMLButtonElement>("[data-site-search] .search-field")?.click());
    if (myPlaces().length) {
      const trouble = board.querySelector<HTMLElement>("[data-mine-trouble]")!;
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
      board.querySelector("[data-mine-retry]")!.addEventListener("click", () => void readFires());
      void readMine(areas).then(found => {
        mine = found;
        pending = false;
        room.style.minBlockSize = "";
        showMine();
        if (dossierEnabled) void readFires();
      }).catch(() => {
        room.style.minBlockSize = "";
        const none = board.querySelector<HTMLElement>("[data-mine-none]")!;
        none.textContent = "Couldn’t load your places. Reload the page to try again.";
        none.hidden = mine.length > 0;
      });
    }
    board.querySelector<HTMLElement>("[data-names]")!.hidden = true;
  });
}
