import { pageAreas, displayPlace, placeHref, preparePlaceLinks, words, type Period, type Place } from "../lib/portal/areas";
import { loadPanel } from "../lib/portal/panels";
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
    function show() {
      const column = counts!.periods.indexOf(time.period) + 1;
      const terms = words(find.value);
      const rows = counts!.rows.filter(([place]) => terms.every(term => words(place.name).some(word => word.startsWith(term))))
        .map(([place, ...values]) => ({
          label: displayPlace(place.name), href: placeHref(place) + (time === times[0] ? "" : "#" + time.key), count: values[column - 1],
        })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
      fillPlaces(list, rows);
      none.hidden = rows.length > 0;
    }
    find.addEventListener("input", show);
    timeChoice(content, next => { time = next; show(); });
    board.querySelector<HTMLElement>("[data-names]")!.hidden = true;
  });
}
