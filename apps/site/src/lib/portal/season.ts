import { setStatusTone } from "../../components/ui/icons";
import { recurrenceEnabled } from "../fire-map/config";
import { formatCount } from "../numbers";
import { pageAreas, preparePlaceLinks } from "./areas";
import { drawSeasonChart, matchedComparison, months, orderedSeasons, seasonLabel, unavailable } from "./charts";
import { element, table } from "./dom";
import { loadPanel, publishCutoff } from "./panels";
import { showRecurrence } from "./recurrence";
import { fillKpi } from "./tiles";

const reasons: Record<string, string> = {
  archive_starts_during_season: "Archive began during the season",
  season_in_progress: "Season in progress",
  known_source_gaps: "Known source gaps",
};
function coverageStatus(partial: boolean, details: string[]) {
  const span = element("span", "", "status-pill");
  const icon = element("span");
  icon.dataset.statusIcon = "";
  span.append(icon, element("span", partial ? "Partial" : "Full season in archive"));
  setStatusTone(span, partial ? "warn" : "ok");
  if (!partial) return span;
  const wrapper = element("div");
  wrapper.append(span, element("p", details.map(reason => reasons[reason] ?? "Coverage gap").join(" · "), "chart-note"));
  return wrapper;
}

export function nationalSeasons(board: HTMLElement, endpoint: string) {
  void loadPanel(board, "national", async content => {
    const areas = await pageAreas(endpoint);
    const [seasons, india] = await Promise.all([areas.seasons().then(orderedSeasons), areas.india()]);
    const current = seasons[0];
    const title = `India fire season ${seasonLabel(current.start_year)}`;
    document.title = `${title} | Open FIMRA`;
    board.querySelector("[data-page-title]")!.textContent = title;
    publishCutoff(board, areas.index.as_of);
    const tiles = [...content.querySelectorAll(".kpi-tile")];
    fillKpi(tiles[0], india.periods.season_to_date.map_detections, "Tree-cover hotspots · all published sensors");
    const { value, scope } = matchedComparison(current);
    fillKpi(tiles[1], value, scope);

    const column = areas.column("viirs_map_detections");
    const complete = seasons.filter(season => !season.coverage.partial && season.monthly.every(([, values]) => values));
    const totals = months.map((_, index) => complete.reduce((sum, season) => sum + season.monthly[index][1]![column], 0));
    const fullMonth = new Intl.DateTimeFormat("en-IN", { month: "long", timeZone: "UTC" });
    const [peak, next] = totals.map((count, index) => ({ count, index })).sort((a, b) => b.count - a.count);
    const top = [peak, next].filter(month => month.count > 0).sort((a, b) => a.index - b.index);
    const labels = top.map(({ index }) => fullMonth.format(new Date(complete[0].monthly[index][0] + "-01")));
    const join = top[1]?.index === top[0]?.index + 1 ? "–" : " and ";
    fillKpi(tiles[2], labels.join(join) || unavailable, labels.length
      ? `Highest VIIRS counts in ${complete.length} complete archived ${complete.length === 1 ? "season" : "seasons"}`
      : "Complete seasons with observations are needed to identify a peak.");

    drawSeasonChart(content, seasons.map(national => ({ national, bins: national })), areas);
    content.querySelector("[data-season-monthly]")!.replaceChildren(table("VIIRS tree-cover hotspots by IST month",
      ["Month", ...seasons.map(season => seasonLabel(season.start_year))], months.map((month, index) => [
        month, ...seasons.map(season => {
          const [date, counts] = season.monthly[index];
          if (!counts) return unavailable;
          const partial = [season.coverage.archive_start_utc, season.coverage.in_progress_day].some(day => day?.startsWith(date));
          return formatCount(counts[column]) + (partial ? " · partial" : "");
        }),
      ]), seasons.map((_, i) => i + 1)));
    content.querySelector("[data-season-coverage]")!.replaceChildren(table("Archive coverage by season",
      ["Season", "Coverage"], seasons.map(season => [seasonLabel(season.start_year),
        coverageStatus(season.coverage.partial, season.coverage.partial_reasons)])));
    if (recurrenceEnabled) void preparePlaceLinks().then(() => showRecurrence(content, areas, async () => seasons));
  });
}
