import { formatCount } from "../lib/numbers";
import { pageAreas } from "../lib/portal/areas";
import { dailySeries, orderedSeasons } from "../lib/portal/charts";
import { loadPanel } from "../lib/portal/panels";
import { showBusiest } from "./busiest";
import { choice, drawBig, drawDays, drawMonths } from "./draw";
import { drawWeeks } from "./weeks";
import { times } from "./times";
import { compareSeasons } from "./numbers";
import { showCutoff } from "./cutoff";

export function seasonBoard(board: HTMLElement, endpoint: string) {
  void loadPanel(board, "season", async content => {
    const areas = await pageAreas(endpoint);
    const [all, india] = await Promise.all([areas.seasons(), areas.india()]);
    const seasons = orderedSeasons(all).map(national => ({ national, bins: national }));
    const part = (name: string) => content.querySelector<HTMLElement>(`[data-${name}]`)!;
    const { map_detections: tree, all_land_detections: land } = india.periods.season_to_date;
    showCutoff(board.querySelector<HTMLElement>("[data-cutoff]")!, areas.index.as_of);
    drawDays(part("days"), dailySeries(india, areas))(times[2]);
    part("tree").textContent = formatCount(tree);
    part("other").textContent = formatCount(land - tree);

    const { comparison, coverage } = seasons[0].national;
    const matched = coverage.comparison;
    const { change } = comparison && matched.matched_days
      ? compareSeasons(comparison.viirs_map_detections, comparison.previous_viirs_map_detections) : { change: null };
    if (change) {
      drawBig(part("big"), `${Math.abs(change)}%`);
      part("big-label").textContent = `${change < 0 ? "fewer" : "more"} hotspots in forest or tree cover than last season`;
    } else {
      drawBig(part("big"), formatCount(tree));
      part("big-label").textContent = "hotspots in forest or tree cover this season";
    }
    if (comparison && matched.matched_days) {
      part("matched").textContent = `${formatCount(comparison.viirs_map_detections)} now and ${formatCount(comparison.previous_viirs_map_detections)} last season, on the same ${formatCount(matched.matched_days)} finished days, from ${matched.satellites.join(" and ")}.`;
    }
    showBusiest(part("busiest"), areas, seasons.map(({ national }) => national));
    drawWeeks(part("weeks-section"), seasons, areas);
    const months = part("months");
    drawMonths(months, seasons, areas);
    if (location.hash === "#numbers") requestAnimationFrame(() => content.querySelector("#numbers")!.scrollIntoView());
    choice(part("land"), land => drawMonths(months, seasons, areas, land as "tree" | "other"));
  });
}
