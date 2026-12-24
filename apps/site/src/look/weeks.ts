import { countTicks } from "../components/ui/chart-axis";
import { formatCount } from "../lib/numbers";
import type { Areas } from "../lib/portal/areas";
import { plusDays, seasonLabel, unavailable } from "../lib/portal/charts";
import { element, graphic, table } from "../lib/portal/dom";
import { choice, type SeasonCounts } from "./draw";

const day = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const height = 270, top = 14, bottom = 28, right = 10;

/** Compare the seasons week by week, from the satellites that every season has. */
export function drawWeeks(section: HTMLElement, seasons: readonly SeasonCounts[], areas: Areas) {
  const { coverage, start_year: year } = seasons[0].national;
  const finished = Math.floor((Date.parse(coverage.complete_days_end_exclusive) - Date.parse(coverage.start)) / (7 * 86_400_000));
  const shown = seasons.slice(0, 3).map(({ national, bins }, age) => ({
    age, counts: bins.weekly_comparable ?? [],
    label: national.start_year === areas.index.current_season ? "This season" : seasonLabel(national.start_year),
  })).filter(({ counts }) => counts.some(count => count !== null));
  const all = Math.max(...shown.map(({ counts }) => counts.length));
  section.hidden = shown.length < 2 || shown[0].age !== 0;
  if (section.hidden) return;
  const inProgress = coverage.in_progress_day !== null;
  const week = (i: number) => day.format(new Date(plusDays(`${year}-11-01`, 7 * i)));
  // The week that is not over would look like a sudden fall, so only the table has it.
  const point = (season: typeof shown[number], i: number) =>
    season.age === 0 && inProgress && i >= finished ? null : season.counts[i] ?? null;

  const host = section.querySelector<HTMLElement>("[data-weeks]")!;
  const parts = section.querySelector<HTMLElement>("[data-part]")!;
  const chart = element("div", "", "weeks"), tip = element("div", "", "tip");
  chart.setAttribute("role", "img");
  chart.setAttribute("aria-label", "Hotspots in forest or tree cover each week, by season. The table below has the numbers.");
  let weeks = all;

  function draw() {
    const width = chart.clientWidth;
    if (!width) return;
    const ticks = countTicks(Math.max(1, ...shown.flatMap(season => Array.from({ length: weeks }, (_, i) => point(season, i) ?? 0))));
    const left = 14 + 8 * formatCount(ticks.at(-1)!).length;
    const x = (i: number) => left + i * (width - left - right) / (weeks - 1);
    const y = (count: number) => height - bottom - count / ticks.at(-1)! * (height - top - bottom);
    const text = (label: string, at: number, down: number, anchor: string) => {
      const node = graphic("text", { x: at, y: down, "text-anchor": anchor });
      node.textContent = label;
      return node;
    };
    const svg = graphic("svg", { width, height, "aria-hidden": "true" });
    for (const tick of ticks) {
      svg.append(graphic("line", { x1: left, x2: width - right, y1: y(tick), y2: y(tick), class: "grid" }),
        text(formatCount(tick), left - 8, y(tick) + 4, "end"));
    }
    const every = Math.max(1, Math.ceil(weeks / Math.max(2, Math.floor((width - left) / 72))));
    for (let i = 0; i < weeks; i += every) {
      svg.append(text(week(i), x(i), height - 6, i === 0 ? "start" : i === weeks - 1 ? "end" : "middle"));
    }
    for (const season of [...shown].reverse()) {
      let d = "", last: number[] | undefined;
      for (let i = 0; i < weeks; i++) {
        const count = point(season, i);
        if (count === null) { last = undefined; continue; }
        d += `${last ? "L" : "M"}${x(i).toFixed(1)} ${y(count).toFixed(1)}`;
        last = [x(i), y(count)];
      }
      svg.append(graphic("path", { d, class: `line-${season.age}` }));
    }
    const newest = shown[0], end = Math.min(weeks, inProgress ? finished : weeks) - 1;
    if (end >= 0) svg.append(graphic("circle", { cx: x(end), cy: y(point(newest, end) ?? 0), r: 4.5, class: "now" }));
    const cross = graphic("line", { y1: top, y2: height - bottom, class: "cross", visibility: "hidden" });
    svg.append(cross);
    tip.hidden = true;
    chart.replaceChildren(svg, tip);
    chart.onpointermove = chart.onpointerdown = event => {
      const i = Math.max(0, Math.min(weeks - 1, Math.round((event.clientX - chart.getBoundingClientRect().left - left) / (x(1) - x(0)))));
      cross.setAttribute("x1", String(x(i)));
      cross.setAttribute("x2", String(x(i)));
      cross.setAttribute("visibility", "visible");
      tip.replaceChildren(element("b", `Week from ${week(i)}`), ...shown.map(season => {
        const count = point(season, i);
        return element("span", `${season.label}: ${count === null ? season.age ? "no data" : "not over yet" : formatCount(count)}`);
      }));
      tip.hidden = false;
      tip.style.insetInlineStart = `${Math.min(width - tip.offsetWidth, Math.max(0, x(i) + 10))}px`;
    };
    chart.onpointerleave = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); };
  }

  const marks = element("div", "", "marks");
  marks.append(...shown.map(({ age, label }) => {
    const mark = element("span"), line = graphic("svg", { width: 24, height: 8, "aria-hidden": "true" });
    line.append(graphic("path", { d: "M0 4H24", class: `line-${age}` }));
    mark.append(line, label);
    return mark;
  }));
  const numbers = element("details");
  numbers.append(element("summary", "See the numbers", "more"), table("Hotspots in forest or tree cover by week",
    ["Week from", ...shown.map(season => season.label)],
    Array.from({ length: all }, (_, i) => [week(i), ...shown.map(({ age, counts }) => {
      const count = counts[i] ?? null;
      return count === null ? unavailable : formatCount(count) + (age === 0 && inProgress && i >= finished ? " so far" : "");
    })]), shown.map((_, i) => i + 1), { visuallyHideCaption: true }));
  host.replaceChildren(marks, chart, numbers);

  parts.hidden = !inProgress || finished < 2;
  const showPart = choice(parts, part => { weeks = part === "all" ? all : finished; draw(); });
  if (!parts.hidden) { weeks = finished; showPart("now"); }
  new ResizeObserver(draw).observe(chart);
}
