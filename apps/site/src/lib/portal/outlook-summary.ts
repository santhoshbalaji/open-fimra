import { forecastDays, outlookDate, outlookExpiry, outlookRun, type OutlookSummary } from "../fire-map/outlook";
import type { Areas, Place } from "./areas";
import { element, link, table } from "./dom";

const percent = new Intl.NumberFormat("en-IN", { style: "percent", maximumFractionDigits: 1 });

export async function showRegionalOutlook(panel: HTMLElement, areas: Areas, place: Place) {
  panel.hidden = false;
  const data = panel.querySelector<HTMLElement>("[data-regional-outlook-data]")!;
  const status = panel.querySelector<HTMLElement>("[data-regional-outlook-status]")!;
  try {
    const index = await areas.version.outlook();
    if (!index?.regional_summaries || !forecastDays(index).length) throw new Error("Outlook unavailable");
    const summary = await areas.version.outlookSummary<OutlookSummary>(areas.summaryPath(place).replace(/summary\.json$/, "outlook.json"));
    if (summary.model_run_at !== index.model_run_at) throw new Error("Outlook summary does not match model run");
    const render = () => {
      const days = new Set(forecastDays(index).map(item => item.valid_at));
      if (!days.size) {
        status.textContent = "Outlook unavailable";
        data.replaceChildren();
        return;
      }
      const rows = summary.days.filter(day => days.has(day.valid_at)).map(day => [
        outlookDate(day.valid_at), day.mean_fwi === null ? "—" : day.mean_fwi.toFixed(1),
        percent.format(day.covered_share),
        ...(day.class_shares?.map(share => percent.format(share)) ?? index.class_names.map(() => "—")),
      ]);
      if (!rows.length) throw new Error("Outlook days unavailable");
      status.textContent = outlookRun(index);
      const credit = element("p", "", "chart-note");
      credit.append(link(index.attribution.credit, index.attribution.url),
        " · ", link(index.attribution.terms, index.attribution.license_url));
      data.replaceChildren(table("Share of covered area by Fire Weather Index class",
        ["Valid date (IST)", "Area mean FWI", "Area covered", ...index.class_names], rows),
        element("p", "Regional averages use the available model cells. Local conditions vary within cells.", "chart-note"), credit);
      setTimeout(render, outlookExpiry(index));
    };
    render();
  } catch {
    status.textContent = "Outlook unavailable";
    data.replaceChildren();
  }
}
