import { countTicks, keepAxisTextSize } from "../../components/ui/chart-axis";
import { densityThresholds } from "../map-symbols";
import { formatCount, formatMeasurement } from "../numbers";
import type { Areas, NationalSeason, Summary } from "./areas";
import { dailySeries, dateLabel, istDate, unavailable } from "./charts";
import { element, graphic, tableFallback } from "./dom";

const monthLabel = new Intl.DateTimeFormat("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
export function drawCalendar(content: HTMLElement, summary: Summary, areas: Areas, season: NationalSeason) {
  const grid = content.querySelector("[data-calendar-months]")!;
  const days = dailySeries(summary, areas);
  const gaps = season.coverage.known_source_gaps.flatMap(gap => {
    const from = Date.parse(gap.from ?? gap.since ?? "");
    if (!Number.isFinite(from)) return [];
    return [[istDate(from), gap.to ? istDate(Date.parse(gap.to) - 1) : days.at(-1)?.[0] ?? istDate(from)]];
  });
  const groups = new Map<string, HTMLElement>();
  grid.replaceChildren();
  const data = days.map(([day, count]) => {
    const month = day.slice(0, 7);
    let group = groups.get(month);
    if (!group) {
      const block = element("div");
      group = element("div", "", "calendar-days");
      groups.set(month, group);
      block.append(element("p", monthLabel.format(new Date(day)), "chart-note"), group);
      const weekday = (new Date(day).getUTCDay() + 6) % 7;
      for (let i = 0; i < weekday; i++) group.append(element("span"));
      grid.append(block);
    }
    const cell = element("span", "", "calendar-day");
    cell.dataset.level = String(densityThresholds.filter(threshold => count >= threshold).length);
    const hasGap = gaps.some(([from, to]) => from <= day && day <= to);
    const partial = day === season.coverage.in_progress_day;
    if (hasGap) cell.dataset.gap = "";
    if (partial) cell.dataset.partial = "";
    const note = [hasGap ? "Known source gap" : "", partial ? "Day in progress" : ""].filter(Boolean).join(" · ");
    cell.title = [dateLabel(day), `${formatCount(count)} hotspots`, note].filter(Boolean).join(" · ");
    group.append(cell);
    return [dateLabel(day), formatCount(count), note || unavailable];
  });
  content.querySelector("[data-calendar-note]")!.textContent = days.length
    ? `${dateLabel(days[0][0])} to ${dateLabel(days.at(-1)![0])} · IST dates, weeks start Monday · all published sensors`
    : "No IST dates are available in this season yet.";
  content.querySelector("[data-calendar-details]")!.replaceChildren(tableFallback(
    "Daily tree-cover hotspots", ["IST date", "Hotspots", "Coverage note"], data));
}

const sensorNames: Record<string, string> = { viirs: "VIIRS", modis: "MODIS", slstr: "Sentinel-3", seviri: "Meteosat" };
const measure = (n: number | null) => n === null ? unavailable : formatMeasurement(n);
export function drawHeatOutput(content: HTMLElement, summary: Summary) {
  const plot = content.querySelector<HTMLElement>("[data-heat-plot]")!;
  const groups = Object.entries(summary.periods.season_to_date.frp_by_sensor_family);
  if (!groups.length) {
    plot.replaceChildren(element("p", "No sensors reported tree-cover hotspots this season.", "chart-note"));
    return;
  }
  const ticks = countTicks(Math.ceil(Math.max(1, ...groups.map(([, power]) => power.max_mw ?? 0))));
  const width = 540, left = 160, right = 516;
  const height = 40 + groups.length * 36;
  const x = (mw: number) => left + mw / ticks.at(-1)! * (right - left);
  const svg = graphic("svg", { viewBox: `0 0 ${width} ${height}`, class: "season-chart", "aria-hidden": "true" });
  keepAxisTextSize(svg);
  function label(value: string, px: number, py: number, anchor = "start") {
    const node = graphic("text", { x: px, y: py, class: "chart-axis", "text-anchor": anchor });
    node.textContent = value;
    svg.append(node);
  }
  ticks.forEach(tick => {
    const px = x(tick);
    svg.append(graphic("line", { x1: px, x2: px, y1: 5, y2: height - 23, class: "chart-gridline" }));
    label(formatMeasurement(tick), px, height - 5, "middle");
  });
  const footnotes = element("ul", "", "heat-measurements");
  const rows = groups.map(([family, power], i) => {
    const name = sensorNames[family] ?? family.toUpperCase();
    const { min_mw: low, max_mw: high, with_frp: measured, observations } = power;
    const median = power.median_mw ?? (low !== null && high !== null && (low === high || measured === 2)
      ? (low + high) / 2 : null);
    const y = 24 + i * 36;
    label(name, 4, y + 4);
    if (low !== null && high !== null) {
      svg.append(graphic("line", { x1: x(low), x2: x(high), y1: y, y2: y, stroke: "var(--site-accent)",
        "stroke-width": 4, "stroke-linecap": "round", "vector-effect": "non-scaling-stroke" }));
      if (median !== null) svg.append(graphic("line", { x1: x(median), x2: x(median), y1: y - 7, y2: y + 7,
        stroke: "var(--site-ink)", "stroke-width": 2, "vector-effect": "non-scaling-stroke" }));
    }
    const sample = `${formatCount(measured)} of ${formatCount(observations)} measured`;
    const range = high === null || low === null ? "No heat-output measurements."
      : high === low ? `${measure(low)} MW` : `${measure(low)}–${measure(high)} MW`;
    const centre = median === null ? measured ? " · median not published" : "" : ` · median ${measure(median)} MW`;
    footnotes.append(element("li", `${name} · ${range} · ${sample}${centre}`, "chart-note"));
    return [name, formatCount(observations), formatCount(measured), measure(low), measure(median), measure(high)];
  });
  plot.replaceChildren(svg, footnotes, tableFallback("Season heat output in megawatts", [
    "Sensor", "Hotspots", "Measured", "Minimum MW", "Median MW", "Maximum MW",
  ], rows));
}
