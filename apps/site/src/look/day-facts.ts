import { formatCount } from "../lib/numbers";
import { dateLabel } from "../lib/portal/charts";

const shortDay = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

export function dailyChart(counts: readonly [string, number][], subject = "Hotspots in forest or tree cover each day", since = "since 1 November") {
  const largest = Math.max(1, ...counts.map(([, count]) => count));
  const busiest = counts.findLast(([, count]) => count === largest);
  return {
    label: `${subject} ${since}.` + (busiest ? ` Highest: ${formatCount(largest)} on ${dateLabel(busiest[0])}.` : ""),
    long: counts.length > 100,
    bars: counts.map(([day, count]) => ({ height: 100 * count / largest, label: `${dateLabel(day)}: ${formatCount(count)}` })),
  };
}

export function dailyPeak(days: readonly [string, number][]) {
  const [day, count] = days.reduce((most, next) => next[1] >= most[1] ? next : most, ["", 0]);
  return count ? { count: formatCount(count), day: shortDay.format(new Date(day)) } : null;
}

export const dailyTable = (days: readonly [string, number][], running: boolean) =>
  days.map(([day, count], i) => [dateLabel(day), formatCount(count) + (running && i === days.length - 1 ? " so far" : "")]).reverse();
