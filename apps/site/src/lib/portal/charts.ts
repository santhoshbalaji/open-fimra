import { countTicks, keepAxisTextSize } from "../../components/ui/chart-axis";
import { formatCount } from "../numbers";
import { type Areas, type NationalSeason, type SeasonBins } from "./areas";
import { element, graphic, table, tableFallback } from "./dom";

const calendarDate = new Intl.DateTimeFormat("en-IN", {
  day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
});
export const dateLabel = (value: string) => calendarDate.format(new Date(value + "T00:00:00Z"));

export const seasonLabel = (year: number) => `${year}–${String(year + 1).slice(-2)}`;
export const months = ["Nov", "Dec", "Jan", "Feb", "Mar", "Apr", "May", "Jun"];
const istOffset = 19_800_000;
const dayMs = 86_400_000;
export const istDate = (time: number) => new Date(time + istOffset).toISOString().slice(0, 10);
export const plusDays = (date: string, days: number) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
export const unavailable = "—";

export function miniLine(values: readonly number[]) {
  const w = 128;
  const h = 34;
  const max = Math.max(1, ...values);
  const svg = graphic("svg", { viewBox: `0 0 ${w} ${h}`, class: "spark", "aria-hidden": "true" });
  const points = values.map((value, i) => [
    2 + i * (w - 4) / Math.max(1, values.length - 1), h - 3 - value / max * (h - 7),
  ]);
  svg.append(graphic("line", { x1: 0, x2: w, y1: h - 3, y2: h - 3, class: "chart-gridline" }));
  svg.append(graphic("polyline", { points: points.map(point => point.join(",")).join(" "),
    fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linejoin": "round" }));
  const last = points.at(-1);
  if (last) svg.append(graphic("circle", { cx: last[0], cy: last[1], r: 2.5, fill: "currentColor" }));
  return svg;
}

export function kpi(label: string, count: number, bins: [string, number][] = [], periodLabel = "") {
  const tile = element("div", "", "surface-card kpi");
  const title = element("p", label, "chart-note");
  const value = element("p", formatCount(count), "kpi-number");
  tile.append(title, value);
  if (bins.length) {
    tile.append(miniLine(bins.map(([, value]) => value)),
      element("p", periodLabel, "chart-note"),
      tableFallback(label + " · " + periodLabel, ["Bin", "Hotspots"], bins.map(([label, count]) => [label, formatCount(count)])));
  }
  return tile;
}

export function dailySeries(summary: { daily: [string, number[]][] }, areas: Areas) {
  const values = new Map(summary.daily);
  const column = areas.column("map_detections");
  const rows: [string, number][] = [];
  for (let day = areas.index.season_series_start; day < areas.index.season_series_end_exclusive; day = plusDays(day, 1)) {
    rows.push([day, values.get(day)?.[column] ?? 0]);
  }
  return rows;
}

export function dailyTrend(days: [string, number][], cutoff: string) {
  const date = istDate(Date.parse(cutoff));
  return days.filter(([day]) => day >= plusDays(date, -6) && day <= date)
    .map(([day, count]): [string, number] => [dateLabel(day), count]);
}

type SeasonSeries = { national: NationalSeason; bins: SeasonBins };
export const orderedSeasons = (seasons: NationalSeason[]) => seasons.sort((a, b) => b.start_year - a.start_year);

/** Monthly VIIRS family bins are distinct from the publisher's matched-day cohort. */
export function seasonCurve(series: SeasonSeries[], areas: Areas, sameElapsed = false) {
  const figure = element("figure", "", "surface-card season-figure");
  figure.append(element("figcaption", "Season curve", "chart-title"));
  figure.append(element("p", sameElapsed
    ? "Cumulative tree-cover hotspots from the VIIRS family through the same elapsed, complete IST months."
    : "Cumulative tree-cover hotspots from the VIIRS family since the archive began in February 2024.", "chart-note"));
  const column = areas.column("viirs_map_detections");
  const cutoff = istDate(Date.parse(areas.index.as_of));
  const current = series[0].national;
  // During July–October the current season is the recently completed one.
  const elapsedMonths = current.coverage.complete_days_end_exclusive.slice(0, 7);
  const latestMonth = current.coverage.in_progress_day && cutoff.slice(0, 7);
  const lastCompletedMonth = current.monthly.filter(([month]) => month < elapsedMonths).length - 1;
  if (sameElapsed) series = series.filter(({ national }) => national.coverage.start >
    istDate(Date.parse(national.coverage.archive_start_utc)));
  const counts = series.map(({ bins, national }) => {
    let sum = 0;
    return bins.monthly.map(([month, values], i) => {
      if (!values || (sameElapsed && i > lastCompletedMonth)) return null;
      return { value: sum += values[column], partial: national.start_year === current.start_year && month === latestMonth };
    });
  });
  const ticks = countTicks(Math.max(0, ...counts.flatMap(row => row.map(point => point?.value ?? 0))));
  const plotX = (i: number) => 112 + i * 54;
  const plotY = (n: number) => 159 - n / ticks.at(-1)! * 145;
  const svg = graphic("svg", { viewBox: "0 0 520 191", "aria-hidden": "true", class: "season-chart" });
  keepAxisTextSize(svg);
  for (const tick of ticks) {
    const y = plotY(tick);
    const label = graphic("text", { x: 97, y: y + 4, "text-anchor": "end", class: "chart-axis" });
    label.textContent = formatCount(tick);
    svg.append(graphic("line", { x1: 103, x2: 507, y1: y, y2: y, class: "chart-gridline" }), label);
  }
  months.forEach((month, i) => {
    const label = graphic("text", { x: plotX(i), y: 181, "text-anchor": "middle", class: "chart-axis" });
    label.textContent = month;
    svg.append(label);
  });
  const legend = element("div", "", "chart-key");
  counts.forEach((row, s) => {
    const color = s === 0 ? "var(--site-accent)" : `var(--chart-series-${2 + (s - 1) % 7})`;
    const dash = s ? `${2 + s * 3} 4` : "";
    const points = row.map((point, i) => point && [plotX(i), plotY(point.value)]);
    const path = points.map((point, i) => point ? `${points[i - 1] ? "L" : "M"}${point.join(" ")}` : "").join(" ");
    svg.append(graphic("path", { d: path, fill: "none", stroke: color, "stroke-width": s ? 2 : 3, "stroke-dasharray": dash }));
    points.forEach((point, i) => {
      if (point) svg.append(graphic("circle", { cx: point[0], cy: point[1], r: 3, stroke: color,
        fill: row[i]?.partial ? "var(--site-surface)" : color, "stroke-width": 2 }));
    });
    const key = element("span");
    const mark = graphic("svg", { width: 24, height: 8, viewBox: "0 0 24 8", "aria-hidden": "true" });
    mark.append(graphic("line", { x1: 0, x2: 24, y1: 4, y2: 4, stroke: color, "stroke-width": 2, "stroke-dasharray": dash }));
    const { start_year, coverage } = series[s].national;
    key.append(mark, seasonLabel(start_year) + (coverage.partial ? " · partial" : ""));
    legend.append(key);
  });
  const hasValues = counts.some(row => row.some(Boolean));
  if (hasValues) figure.append(svg, legend);
  else figure.append(element("p", "No complete months to compare yet.", "chart-note"));
  figure.append(element("p", sameElapsed
    ? "The first archived season began partway through the season and is excluded here. Known source gaps can reduce counts."
    : "An open marker shows the current partial month. Known source gaps can reduce counts.", "chart-note"));
  figure.append(tableFallback("Cumulative VIIRS tree-cover hotspots", ["Month", ...series.map(({ national }) => seasonLabel(national.start_year))],
    months.map((month, i) => [month, ...counts.map(row => {
      const point = row[i];
      return point ? formatCount(point.value) + (point.partial ? " (partial month)" : "") : unavailable;
    })])));
  return figure;
}

export function matchedDays(national: NationalSeason, bins: SeasonBins, heading: "h2" | "h3" = "h2") {
  const { comparison } = national.coverage;
  const section = element("div", "", "surface-card matched-days");
  section.append(element(heading, "Same elapsed IST days", "chart-title"));
  if (!bins.comparison || comparison.previous_start_year == null) {
    section.append(element("p", "No matched archive dates are available yet.", "chart-note"));
    return section;
  }
  const { viirs_map_detections: current, previous_viirs_map_detections: previous } = bins.comparison;
  section.append(element("p", `${comparison.satellites.join(" and ")} VIIRS · ${formatCount(comparison.matched_days)} matched completed days. Dates outside the archive or with known unresolved cohort gaps are excluded.`, "chart-note"));
  const readable = (ranges: [string, string][]) => ranges.map(([start, end]) =>
    start === plusDays(end, -1) ? dateLabel(start) : `${dateLabel(start)} – ${dateLabel(plusDays(end, -1))}`).join(", ");
  section.append(table("Matched tree-cover hotspots", ["Season", "Hotspots", "Matched IST dates"], [
    [seasonLabel(national.start_year), formatCount(current), readable(comparison.current_ranges)],
    [seasonLabel(comparison.previous_start_year), formatCount(previous), readable(comparison.previous_ranges)],
  ]));
  return section;
}
