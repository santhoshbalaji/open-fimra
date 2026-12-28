import { formatCount } from "../lib/numbers";
import { mapHref } from "./number-links";
import { link } from "../lib/portal/dom";
import { openPage } from "../lib/portal/areas";
import { dailySeries, orderedSeasons } from "../lib/portal/charts";
import { loadPanel } from "../lib/portal/panels";
import { showBusiest } from "./busiest";
import { isMonth, monthName, openMonths } from "../lib/fire-map/months";
import { choice, dayNumbers, drawBig, drawDays, drawMonths, peakDay, timeChoice } from "./draw";
import { showRule } from "./large-rule";
import { keepMonthRoom, monthWords, sourceLine } from "./month";
import { monthView } from "./month-view";
import { drawWeeks } from "./weeks";
import { times } from "./times";
import { compareSeasons } from "./numbers";
import { showCutoff } from "./cutoff";

export function seasonBoard(board: HTMLElement, endpoint: string) {
  const title = board.querySelector("h1")!, now = title.textContent!;
  const requested = location.hash.slice(1);
  keepMonthRoom(board);
  if (isMonth(requested)) title.textContent = monthName(requested);
  void loadPanel(board, "season", async content => {
    const { areas, files } = await openPage(endpoint, "season", async (version, opened) => {
      openMonths(version).catch(() => { /* Asked again below. */ });
      const { seasons, india } = await opened;
      return Promise.all([seasons(), india()]);
    });
    if (!files) throw new Error("The numbers did not load");
    showRule(board, areas.version);
    const [all, india] = files, past = await openMonths(areas.version).catch(() => null);
    const seasons = orderedSeasons(all).map(national => ({ national, bins: national }));
    const part = (name: string) => content.querySelector<HTMLElement>(`[data-${name}]`)!;
    const { map_detections: tree, all_land_detections: land } = india.periods.season_to_date;
    showCutoff(board.querySelector<HTMLElement>("[data-cutoff]")!, areas.index.as_of);
    const days = dailySeries(india, areas);
    drawDays(part("days"), days)(times[2]);
    peakDay(part("peak"), days);
    dayNumbers(part("day-numbers"), days);
    // The same total as on the map, so it comes first. The comparison has fewer satellites and days.
    drawBig(part("count"), formatCount(tree));
    part("other").textContent = formatCount(land - tree);

    const { comparison, coverage } = seasons[0].national;
    const matched = coverage.comparison;
    if (comparison && matched.matched_days) {
      const { viirs_map_detections: now, previous_viirs_map_detections: before } = comparison;
      const { change } = compareSeasons(now, before);
      part("change").textContent = change === null ? `${formatCount(now)}, against ${formatCount(before)}`
        : change ? `${Math.abs(change)}% ${change < 0 ? "fewer" : "more"} hotspots` : "About the same";
      part("matched").textContent = `${change === null ? "" : `${formatCount(now)} now and ${formatCount(before)} last season, `}on the same ${formatCount(matched.matched_days)} finished days, from ${matched.satellites.join(" and ")} only.`.replace(/^o/, "O");
      part("why").textContent = now < tree ? `This leaves out ${formatCount(tree - now)} hotspots of other satellites and other days, so that both seasons are counted in the same way.` : "";
      part("against").hidden = false;
    }
    drawWeeks(part("weeks-section"), seasons, areas);
    const months = part("months");
    drawMonths(months, seasons, areas);
    showBusiest(part("busiest"), areas, seasons.map(({ national }) => national));
    const live = part("live"), source = sourceLine(board.querySelector<HTMLElement>("[data-cutoff]")!);
    const archive = past && monthView(part("month-view"), { areas, months: past });
    const monthsInSeason = (past?.rows ?? []).filter(({ month }) => month >= `${areas.index.current_season}-11`).reverse();
    part("month-links").hidden = !monthsInSeason.length;
    part("month-map-links").replaceChildren(...monthsInSeason.map(({ month }) => {
      const anchor = link(monthName(month), mapHref({ window: month }));
      anchor.className = "more";
      return anchor;
    }));
    // The page shows when the month is there, so nothing moves.
    let first: Promise<void> | undefined;
    timeChoice(board, () => {
      archive?.hide();
      live.hidden = false;
      title.textContent = now;
      source.today();
    }, { months: past, show: month => {
      live.hidden = true;
      title.textContent = monthWords(past!, month);
      void source.month(past!, month);
      const shown = archive!.show(month);
      first ??= shown;
    } });
    await first;
    delete board.querySelector<HTMLElement>("[data-times-room]")!.dataset.waiting;
    if (location.hash === "#numbers") requestAnimationFrame(() => content.querySelector("#numbers")!.scrollIntoView());
    choice(part("land"), land => drawMonths(months, seasons, areas, land as "tree" | "other"));
  });
}
