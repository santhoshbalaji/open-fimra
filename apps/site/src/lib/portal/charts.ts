import { countTicks, keepAxisTextSize } from "../../components/ui/chart-axis";
import { formatCount } from "../numbers";
import { type Areas, type NationalSeason, type SeasonBins } from "./areas";
import { element, graphic, tableFallback } from "./dom";

const calendarDate = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const dateLabel = (value: string) => calendarDate.format(new Date(value + "T00:00:00Z"));
export const seasonLabel = (year: number) => `${year}–${String(year + 1).slice(-2)}`;
export const months = ["Nov", "Dec", "Jan", "Feb", "Mar", "Apr", "May", "Jun"];
const istOffset = 19_800_000;
const dayMs = 86_400_000;
export const istDate = (time: number) => new Date(time + istOffset).toISOString().slice(0, 10);
export const plusDays = (date: string, days: number) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
export const unavailable = "—";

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

export function matchedComparison(national: NationalSeason, bins: SeasonBins = national) {
  const { comparison } = national.coverage;
  if (!bins.comparison || !comparison.matched_days || comparison.previous_start_year == null) {
    return { value: unavailable, scope: "No matching days in the archive yet." };
  }
  const current = bins.comparison.viirs_map_detections;
  const previous = bins.comparison.previous_viirs_map_detections;
  const value = previous
    ? new Intl.NumberFormat("en-IN", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" })
      .format((current - previous) / previous).replace(/^-/, "−")
    : unavailable;
  const totals = `${formatCount(current)} vs ${formatCount(previous)} hotspots`;
  const scope = `${totals} over ${formatCount(comparison.matched_days)} matched IST days. ${comparison.satellites.join(" and ")} VIIRS. Days with known gaps are excluded from both seasons.${previous ? "" : " Last season’s count was zero."}`;
  return { value, scope };
}

function axisLabel(text: string, x: number, y: number, anchor = "middle") {
  const label = graphic("text", { x, y, "text-anchor": anchor, class: "chart-axis" });
  label.textContent = text;
  return label;
}

export function drawSeasonChart(content: HTMLElement, source: SeasonSeries[], areas: Areas, local = false) {
  const heading = content.querySelector("[data-curve-title]")!;
  const note = content.querySelector("[data-curve-note]")!;
  const plot = content.querySelector<HTMLElement>("[data-curve-plot]")!;
  const column = areas.column("viirs_map_detections");
  const current = source[0].national;
  const completed = current.monthly.filter(([month]) => month < current.coverage.complete_days_end_exclusive.slice(0, 7)).length;
  const bars = local && completed < 2;
  if (local) {
    plot.toggleAttribute("data-early-season", bars);
    heading.textContent = bars ? "Early season compared" : "Season comparison";
    note.textContent = bars
      ? completed ? "November is the first complete month. Compare its VIIRS tree-cover hotspots across seasons."
        : "The first complete IST month will appear here when November ends."
      : "Cumulative VIIRS tree-cover hotspots through the same complete IST months in each season.";
  } else {
    note.textContent = "Cumulative VIIRS tree-cover hotspots, November to June. An open circle marks the current partial month.";
  }
  if (bars && !completed) {
    plot.replaceChildren();
    return;
  }
  const series = local ? source.filter(({ national }) => national.coverage.start >= istDate(Date.parse(national.coverage.archive_start_utc))) : source;
  const counts = series.map(({ bins, national }) => {
    let sum = 0;
    return bins.monthly.map(([month, values], i) => {
      if (!values || local && i >= completed) return null;
      return {
        value: bars ? values[column] : sum += values[column],
        partial: national.start_year === current.start_year && Boolean(current.coverage.in_progress_day?.startsWith(month)),
      };
    });
  });
  const values = counts.flatMap(row => row.flatMap(point => point ? [point.value] : []));
  if (!values.length) {
    plot.replaceChildren(element("p", "No archived months are available to compare.", "chart-note"));
    return;
  }
  const ticks = countTicks(Math.max(...values));
  const width = 560;
  const svg = graphic("svg", { viewBox: `0 0 ${width} 202`, "aria-hidden": "true", class: "season-chart" });
  keepAxisTextSize(svg);
  const plotY = (n: number) => 172 - n / ticks.at(-1)! * 155;
  const lastMonth = local ? completed : months.length;
  const plotX = (i: number) => 105 + (i + .5) * 440 / Math.max(1, bars ? series.length : lastMonth);
  ticks.forEach(tick => {
    const y = plotY(tick);
    svg.append(graphic("line", { x1: 99, x2: 550, y1: y, y2: y, class: "chart-gridline" }),
      axisLabel(formatCount(tick), 90, y + 4, "end"));
  });
  if (!bars) months.slice(0, lastMonth).forEach((month, i) => svg.append(axisLabel(month, plotX(i), 193)));
  const legend = element("div", "", "chart-key");
  const currentMarks = graphic("g");
  counts.forEach((row, index) => {
    const { start_year, coverage } = series[index].national;
    const color = index ? `var(--chart-series-${2 + (index - 1) % 7})` : "var(--site-accent)";
    const dash = index ? `${2 + index * 3} 4` : "";
    if (bars) {
      if (!row[0]) return;
      const position = series.length - 1 - index;
      const y = plotY(row[0].value);
      svg.append(graphic("rect", { x: plotX(position) - 21, y, width: 42, height: 172 - y, rx: 2, fill: color }),
        axisLabel(String(start_year), plotX(position), 193));
      return;
    }
    const marks = index === 0 ? currentMarks : svg;
    const points = row.map((point, i) => point && [plotX(i), plotY(point.value)]);
    const d = points.map((point, i) => point ? `${points[i - 1] ? "L" : "M"}${point.join(" ")}` : "").join(" ");
    marks.append(graphic("path", { d, fill: "none", stroke: color, "stroke-width": index ? 1.5 : 2.5,
      "stroke-dasharray": dash, "vector-effect": "non-scaling-stroke" }));
    points.forEach((point, i) => {
      if (point) marks.append(graphic("circle", { cx: point[0], cy: point[1], r: index ? 2.5 : 3.5,
        stroke: color, fill: row[i]?.partial ? "var(--site-surface)" : color, "stroke-width": 1.5,
        "vector-effect": "non-scaling-stroke" }));
    });
    const key = element("span");
    const mark = graphic("svg", { width: 24, height: 8, viewBox: "0 0 24 8", "aria-hidden": "true" });
    mark.append(graphic("line", { x1: 0, x2: 24, y1: 4, y2: 4, stroke: color, "stroke-width": 2, "stroke-dasharray": dash }));
    key.append(mark, seasonLabel(start_year) + (index === 0 ? " (current)" : coverage.partial ? " (partial)" : ""));
    legend.append(key);
  });
  if (!bars) svg.append(currentMarks);
  const fallback = tableFallback(bars ? "November VIIRS tree-cover hotspots" : "Cumulative VIIRS tree-cover hotspots",
    ["Month", ...series.map(({ national }) => seasonLabel(national.start_year))],
    months.slice(0, lastMonth).map((month, i) => [month, ...counts.map(row => {
      const point = row[i];
      return point ? formatCount(point.value) + (point.partial ? " (partial month)" : "") : unavailable;
    })]));
  plot.replaceChildren(svg, ...(bars ? [] : [legend]), fallback);
}
