import { recurrenceCoverageLabel } from "../fire-map/publication";
import { formatCount } from "../numbers";
import { displayPlace, placeHref, type Areas, type NationalSeason, type Place } from "./areas";
import { seasonLabel } from "./charts";
import { element, link, table, tableFallback } from "./dom";
import { loadPanel } from "./panels";

export function showRecurrence(board: HTMLElement, areas: Areas, seasons: () => Promise<NationalSeason[]>, place?: Place) {
  return loadPanel(board, "recurrence", async content => {
    const { index, district } = await areas.version.recurrence();
    const { coverage } = index;
    content.querySelector("[data-recurrence-status]")!.textContent = recurrenceCoverageLabel(coverage);
    const preview = content.querySelector("[data-recurrence-preview]")!;
    preview.replaceChildren();
    const completed = coverage.seasons?.filter(season => season.complete) ?? [];
    if (completed.length) preview.append(element("p",
      `Complete archived seasons: ${completed.map(season => seasonLabel(season.id)).join(", ")}.`, "chart-note"));
    if (place?.state_lgd_code && coverage.first_year !== null) {
      const total = await district(place.lgd_code);
      const seasonsLabel = total.seasons === 1 ? "season" : "seasons";
      preview.append(element("p", `${formatCount(total.seasons)} archived fire ${seasonsLabel} had a detection somewhere in this district, including partial seasons.`, "chart-note"));
    } else if (!place && completed.length) {
      const [india, national] = await Promise.all([areas.india(), seasons()]);
      const byCode = new Map(areas.index.states.map(state => [state.lgd_code, state]));
      const recent = (india.top_areas?.last_7d ?? []).slice(0, 5).flatMap(([code]) => {
        const state = byCode.get(code);
        return state ? [state] : [];
      });
      const complete = national.filter(season => completed.some(item => item.id === season.start_year)).slice(0, 3);
      if (recent.length && complete.length) {
        const index = areas.column("viirs_map_detections");
        const rows = await Promise.all(recent.map(async state => {
          const history = await Promise.all(complete.map(season => areas.areaSeason(state, season).catch(() => null)));
          const active = history.filter(season => season?.monthly.some(([, values]) => (values?.[index] ?? 0) > 0)).length;
          return [link(displayPlace(state.name), placeHref(state)), history.some(season => season === null)
            ? "Partial data" : `${active} of ${complete.length}`];
        }));
        preview.append(table("Repeat detections in states with the most recent activity", ["State", "Complete seasons with detections"], rows, [1]));
      }
    }
    const rows = Object.entries(coverage.satellites_by_year).sort().map(([year, satellites]) => [year, satellites.join(", ")]);
    if (rows.length) preview.append(tableFallback("VIIRS satellites by calendar year", ["Year", "Satellites"], rows, "VIIRS satellites by calendar year"));
  });
}
