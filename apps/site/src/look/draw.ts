import { isMonth } from "../lib/fire-map/months";
import { archiveSeasonYear } from "../lib/fire-map/archive-seasons";
import { formatCount } from "../lib/numbers";
import type { Areas, NationalSeason, SeasonBins } from "../lib/portal/areas";
import { months, seasonLabel, unavailable } from "../lib/portal/charts";
import { element, table } from "../lib/portal/dom";
import { monthChoice, type ArchiveChoices } from "./month";
import { peakLabel } from "./numbers";
import { times, type Time } from "./times";

import { dailyChart, dailyPeak, dailyTable } from "./day-facts";

/** Join a set of buttons where one is chosen. */
export function choice(group: HTMLElement, choose: (value: string) => void) {
  const buttons = [...group.querySelectorAll<HTMLButtonElement>("button")];
  function show(value: string) {
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.value === value));
  }
  for (const button of buttons) button.addEventListener("click", () => { show(button.value); choose(button.value); });
  return show;
}

/** Keep the chosen time in the address, so a link or a reload opens the same view.
 * With past months, a month in the address shows that month in place of a recent time. */
export function timeChoice(board: HTMLElement, change: (time: Time) => void, past?: ArchiveChoices & {
  remember?: boolean;
  show: (key: string) => void;
  showUnavailable?: boolean;
}) {
  let archive: ArchiveChoices | undefined = past;
  const wanted = () => location.hash.slice(1);
  const fromAddress = () => times.find(time => time.key === wanted()) ?? times[0];
  const pastFromAddress = () => archive?.months?.has(wanted()) || archive?.seasons?.some(({ key }) => key === wanted()) ? wanted() : undefined;
  const plain = () => location.pathname + location.search;
  const chooseTime = (key: string) => {
    const address = key === times[0].key ? plain() : "#" + key;
    if (!past?.remember || new URL(address, location.href).href !== location.href) {
      history[past?.remember || pastFromAddress() ? "pushState" : "replaceState"](null, "", address);
    }
    update();
  };
  const show = choice(board.querySelector<HTMLElement>("[data-times]")!, chooseTime);
  const pick = past && monthChoice(board, key => {
    history.pushState(null, "", key ? "#" + key : plain());
    update();
  }, past.seasons);
  pick?.fill(past!.months);
  function update() {
    const key = pastFromAddress();
    const requested = wanted();
    const unavailable = past?.showUnavailable && (isMonth(requested) || archiveSeasonYear(requested)) ? requested : undefined;
    show(key || unavailable ? "" : fromAddress().key);
    pick?.show(key, requested);
    if (key || unavailable) past!.show((key ?? unavailable)!); else change(fromAddress());
  }
  addEventListener("hashchange", update);
  update();
  return {
    choose: chooseTime,
    setArchive(next: ArchiveChoices) {
      archive = next;
      pick?.fill(next.months, next.seasons);
      update();
    },
  };
}

/** Longer numbers are drawn a little smaller, so they always fit. */
export function drawBig(host: HTMLElement, text: string) {
  host.textContent = text;
  host.style.setProperty("--characters", String(Math.max(3, text.length)));
}

export interface PlaceRow { label: string; detail?: string; href: string; count: number | null }
export function fillPlaces(list: HTMLElement, rows: readonly PlaceRow[], share = true) {
  const largest = Math.max(1, ...rows.map(row => row.count ?? 0));
  list.replaceChildren(...rows.map(row => {
    const name = element("span", row.label);
    if (row.detail) name.append(element("small", row.detail));
    const anchor = element("a");
    anchor.href = row.href;
    anchor.append(name, element("b", row.count === null ? unavailable : formatCount(row.count)));
    if (share && row.count !== null) {
      const bar = element("i");
      bar.style.setProperty("--share", `${100 * row.count / largest}%`);
      anchor.append(bar);
    }
    const item = element("li");
    item.append(anchor);
    return item;
  }));
}

/** Show a long list a part at a time. */
export function pages(section: HTMLElement, size: number, shown?: (count: number, all: number) => void) {
  const list = section.querySelector<HTMLElement>("[data-rows]")!;
  const more = section.querySelector<HTMLButtonElement>("[data-more]")!;
  let rows: PlaceRow[] = [];
  let limit = size;
  function show() {
    fillPlaces(list, rows.slice(0, limit), false);
    more.hidden = rows.length <= limit;
    shown?.(Math.min(limit, rows.length), rows.length);
  }
  more.addEventListener("click", () => {
    const next = limit;
    limit += size;
    show();
    list.querySelectorAll("a")[next]?.focus();
  });
  return (next: PlaceRow[]) => { rows = next; limit = size; show(); };
}

/** Show a list a part at a time, with a way back. The rows keep their place on the page. */
export function steps<T>(section: HTMLElement, size: number, draw: (rows: readonly T[]) => unknown) {
  const part = (name: string) => section.querySelector<HTMLElement>(`[data-${name}]`)!;
  const bar = part("steps"), previous = part("previous"), next = part("next");
  let rows: readonly T[] = [], first = 0;
  function show() {
    const last = Math.min(first + size, rows.length);
    const drawn = draw(rows.slice(first, last));
    bar.hidden = rows.length <= size;
    part("range").textContent = `${formatCount(first + 1)}–${formatCount(last)} of ${formatCount(rows.length)}`;
    // A disabled button would lose the focus.
    previous.setAttribute("aria-disabled", String(!first));
    next.setAttribute("aria-disabled", String(last >= rows.length));
    return drawn;
  }
  function move(by: number) {
    if (first + by < 0 || first + by >= rows.length) return;
    first += by;
    show();
  }
  previous.addEventListener("click", () => move(-size));
  next.addEventListener("click", () => move(size));
  return (all: readonly T[]) => { rows = all; first = 0; return show(); };
}

/** A list where a row changes the page instead of opening another one. */
export interface Row { label: string; /** Stands under the label, and a note beside it. */ detail?: string; note?: string; count?: number; choose: (button: HTMLButtonElement) => void }
export function fillRows(list: HTMLElement, rows: readonly Row[]) {
  const largest = Math.max(1, ...rows.map(row => row.count ?? 0));
  list.replaceChildren(...rows.map(row => {
    const button = element("button");
    button.type = "button";
    const name = element("span", row.label);
    if (row.detail) name.append(element("small", row.detail));
    button.append(name);
    if (row.note) button.append(element("small", row.note));
    if (row.count !== undefined) {
      button.append(element("b", formatCount(row.count)));
      const bar = element("i");
      bar.style.setProperty("--share", `${100 * row.count / largest}%`);
      button.append(bar);
    }
    button.addEventListener("click", () => row.choose(button));
    const item = element("li");
    item.append(button);
    return item;
  }));
}

export function drawDays(host: HTMLElement, days: readonly [string, number][], subject = "Hotspots in forest or tree cover each day", since = "since 1 November") {
  const chart = dailyChart(days, subject, since);
  host.classList.toggle("is-long", chart.long);
  host.setAttribute("role", "img");
  host.setAttribute("aria-label", chart.label);
  host.replaceChildren(...chart.bars.map(({ height, label }) => {
    const bar = element("i");
    bar.style.blockSize = `${height}%`;
    bar.title = label;
    return bar;
  }));
  return (time: { days: number }) => {
    const first = days.length - time.days;
    [...host.children].forEach((bar, i) => bar.classList.toggle("on", i >= first));
  };
}

/** The busiest day in words, or the last of them. Without a hotspot there is none. */
export function peakDay(line: HTMLElement, days: readonly [string, number][]) {
  const peak = dailyPeak(days);
  line.replaceChildren(...peak ? ["Most ", element("b", peak.count), ` on ${peak.day}`] : []);
}

/** The bars say little to a keyboard or a screen reader, so the same counts are in a table. The newest day is first. */
export function dayNumbers(host: HTMLElement, days: readonly [string, number][], caption = "Hotspots in forest or tree cover by day", unit = "Hotspots", running = true) {
  const numbers = element("details");
  numbers.open = host.querySelector("details")?.open ?? false;
  numbers.append(element("summary", "See the numbers", "more"), table(caption, ["Day in India", unit],
    dailyTable(days, running),
    [1], { visuallyHideCaption: true }));
  host.replaceChildren(numbers);
}

export type SeasonCounts = { national: NationalSeason; bins: SeasonBins };
/** The newest season first. Months outside the archive have no bar. */
export function drawMonths(host: HTMLElement, seasons: readonly SeasonCounts[], areas: Areas, land: "tree" | "other" = "tree") {
  const tree = areas.column("map_detections");
  const all = areas.column("all_land_detections");
  const shown = seasons.slice(0, 3).map(({ national, bins }) => ({
    national,
    label: national.start_year === areas.index.current_season ? "This season" : seasonLabel(national.start_year),
    counts: bins.monthly.map(([, values]) => values && (land === "tree" ? values[tree] : values[all] - values[tree])),
  }));
  const { top, label } = peakLabel(Math.max(0, ...shown.flatMap(season => season.counts.map(count => count ?? 0))));
  const chart = element("div", "", "months");
  chart.setAttribute("role", "img");
  const subject = land === "tree" ? "Hotspots in forest or tree cover" : "Hotspots on other land";
  chart.setAttribute("aria-label", `${subject} by month. The table below has the numbers.`);
  chart.append(element("b", label), ...months.map((month, i) => {
    const bars = element("span");
    shown.forEach(({ counts, label: season }, age) => {
      const count = counts[i];
      if (count === null) return;
      const bar = element("i", "", `season-${age}`);
      bar.style.blockSize = `${100 * count / top}%`;
      bar.title = `${month}, ${season}: ${formatCount(count)}`;
      bars.prepend(bar);
    });
    const column = element("div");
    column.append(bars, element("em", month));
    return column;
  }));
  const marks = element("div", "", "marks");
  shown.forEach(({ label: season }, age) => {
    const mark = element("span");
    mark.append(element("i", "", `season-${age}`), season);
    marks.prepend(mark);
  });
  const numbers = element("details");
  const inProgress = shown[0]?.national.coverage.in_progress_day;
  numbers.append(element("summary", "See the numbers", "more"), table(`${subject} by month`,
    ["Month", ...shown.map(season => season.label)],
    months.map((month, i) => [month, ...shown.map(({ counts, national }) => {
      const count = counts[i];
      if (count === null) return unavailable;
      const partial = Boolean(national.start_year === areas.index.current_season && inProgress?.startsWith(national.monthly[i][0]));
      return formatCount(count) + (partial ? " so far" : "");
    })]), shown.map((_, i) => i + 1), { visuallyHideCaption: true }));
  host.replaceChildren(chart, marks, numbers);
}
