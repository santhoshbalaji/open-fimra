import type { EventSummary } from "../lib/dossier/data";
import { extent, polygons } from "../lib/dossier/outline";
import type { PassRow } from "../lib/dossier/passes";
import { formatCount } from "../lib/numbers";
import { element, graphic, table } from "../lib/portal/dom";
import { istDate, plusDays } from "../lib/timestamps";
import { stamp, type Newest } from "./newest";
import { clockTime, dayCounts, dayName, dayRange, isCoarse, joinWords, passDays, providerOf, satelliteOf } from "./passes-time";

const plural = (count: number, one: string, many = one + "s") => `${formatCount(count)} ${count === 1 ? one : many}`;
const timeOf = (date: string) => Object.assign(element("time", clockTime(date)), { dateTime: date });
/** A longer record starts with its newest days. */
const mostDays = 12;

/** Draw one small outline for each pass, all at the same scale. */
function thumbnails(passes: readonly PassRow[]) {
  const bounds = extent(passes.flatMap(pass => pass.outline ?? []));
  if (!bounds) return () => undefined;
  const [west, south, east, north] = bounds;
  const wide = Math.cos((south + north) / 2 * Math.PI / 180);
  const size = Math.max((east - west) * wide, north - south) * 1.2;
  const x = (lng: number) => ((lng - (west + east) / 2) * wide / size + .5) * 52;
  const y = (lat: number) => (((south + north) / 2 - lat) / size + .5) * 52;
  return ({ outline }: PassRow) => {
    if (!outline) return;
    const picture = graphic("svg", { viewBox: "0 0 52 52", "aria-hidden": "true" });
    picture.append(graphic("path", { d: polygons(outline).flat()
      .map(ring => `M${ring.map(([lng, lat]) => `${x(lng).toFixed(1)} ${y(lat).toFixed(1)}`).join("L")}Z`).join("") }));
    return picture;
  };
}

/** One row for each day. A day opens to its passes, and choosing a pass draws its outline on the map. */
export function showTimeline(board: HTMLElement, event: EventSummary, newestFirst: readonly PassRow[], newest: Newest,
  { steps, stage, duration, show }: { steps: HTMLElement; stage: HTMLElement; duration: string; show: (pass?: PassRow) => void }) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  const control = <T extends HTMLElement = HTMLElement>(name: string) => steps.querySelector<T>(`[data-${name}]`)!;
  const label = control("chosen"), reset = control<HTMLButtonElement>("all-passes");
  const back = control<HTMLButtonElement>("earlier"), next = control<HTMLButtonElement>("later"), every = part<HTMLButtonElement>("every-pass");
  const passes = [...newestFirst].reverse(), { later } = newest;
  const canDraw = passes.some(pass => pass.outline);

  const partial = event.dossier?.passes?.partial;
  const viirs = passes.filter(pass => !isCoarse(pass)).length, count = partial || !viirs ? event.pass_count_by_sensor.VIIRS : viirs;
  part("seen").textContent = `First seen ${stamp(event.first_seen, newest.ended)} · ${plural(event.viirs_count, "hotspot")}${
    count ? ` in ${plural(count, "pass", "passes")}` : ""}`;
  if (duration) {
    const since = element("span", duration);
    since.dataset.seenDuration = "";
    part("seen").append(since);
  }

  const coarse = new Map<string, number>();
  for (const pass of passes.filter(isCoarse)) coarse.set(satelliteOf(pass), (coarse.get(satelliteOf(pass)) ?? 0) + 1);
  const scans = event.dossier?.meteosat?.rows.map(row => row.observed_at);
  const others = [...[...coarse].map(([name, times]) => `${name} (${plural(times, "pass", "passes")})`),
    ...(scans?.length ? [`Meteosat-9 (${plural(scans.length, "scan")})`] : [])];
  const seen = new Set(passes.map(satelliteOf));
  const operators = [...new Set(later.map(pass => pass.satellite))]
    .filter(satellite => !seen.has(satellite) && providerOf(satellite))
    .map(satellite => `${satellite} (${providerOf(satellite)})`);

  const days = passes.length || later.length ? passDays(passes, later, scans) : [];
  const notes = [later.length ? "Nearby and None count only later passes. Nearby heat may be a different fire." : "",
    operators.length ? `Later passes also came from ${joinWords(operators)}.` : "",
    others.length ? `Here counts VIIRS passes. ${joinWords(others)} also saw heat here.` : "",
    partial ? "The oldest passes are not listed." : "", !newest.complete ? "Some later passes have no time, so they are not in the table." : "",
    !days.length ? "The passes of this fire are not listed." : ""];
  const note = part("passes-note");
  note.textContent = notes.filter(Boolean).join(" ");
  note.hidden = !note.textContent;
  part("days").hidden = part("times-note").hidden = !days.length;
  control("fire-steps").hidden = !canDraw || passes.length < 2;
  every.hidden = !days.length;
  if (!days.length) return;

  const newestPass = passes.findLastIndex(pass => pass.outline);
  let at = newestPass >= 0 ? newestPass : undefined;
  let drawn: number | undefined;
  const open = new Set<number>();
  const laterOpen = new Set<number>();
  let all = days.length <= mostDays;

  const thumbnail = thumbnails(passes);
  const counts = days.map(day => dayCounts(day, passes, event.last_seen, later.length > 0));
  const largest = Math.max(1, ...counts.map(row => row.hotspots ?? 0));
  const number = (value: number | null) => element("span", value === null ? "–" : formatCount(value), value ? "" : "quiet");
  // A run of quiet days shares one row. A day with heat in the fire always has its own row.
  const groups: number[][] = [];
  const quiet = (i: number) => !days[i].seen.length && !days[i].scans.length;
  days.forEach((day, i) => {
    const run = groups.at(-1);
    if (run && quiet(i) && quiet(i - 1) && istDate(Date.parse(day.date)) === plusDays(istDate(Date.parse(days[i - 1].date)), 1)) run.push(i);
    else groups.push([i]);
  });
  const names = groups.map(indices => dayRange(days[indices[0]].date, days[indices.at(-1)!].date));
  const buttons = groups.map((_, i) => {
    const button = element("button", names[i]);
    button.type = "button";
    button.onclick = () => {
      if (!open.delete(i)) { open.add(i); laterOpen.add(i); }
      update();
    };
    return button;
  });
  const notesByDay = groups.map(indices => {
    const first = indices[0];
    const { here } = counts[first];
    const beside = indices.reduce((sum, i) => sum + (counts[i].nearby ?? 0), 0);
    const none = indices.reduce((sum, i) => sum + (counts[i].none ?? 0), 0);
    const words = quiet(first) ? (beside || none ? "No heat here" : "No pass listed") : here ? `${formatCount(here)} here` : "Heat here";
    return element("span", beside ? `${words} · ${formatCount(beside)} nearby` : words, "day-note");
  });
  const grid = table("Satellite passes by day", ["Day", "Passes", "Hotspots"], groups.map((indices, i) => {
    const hotspots = counts[indices[0]].hotspots;
    const cell = element("span", "", "bar"), bar = element("i");
    bar.style.inlineSize = `${100 * (hotspots ?? 0) / largest}%`;
    bar.hidden = !hotspots;
    const track = element("span");
    track.append(bar);
    cell.append(track, number(hotspots));
    return [buttons[i], notesByDay[i], cell];
  }), [2], { visuallyHideCaption: true });
  grid.classList.add("by-day");
  const rows = [...grid.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  const lists = rows.map((row, i) => {
    const holder = element("tr"), cell = element("td"), list = element("div", "", "passes");
    cell.colSpan = 3;
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", `Passes on ${names[i]}`);
    cell.append(list);
    holder.append(cell);
    row.after(holder);
    return holder;
  });
  part("days").replaceChildren(grid);
  const passGroup = (index: number) => groups.findIndex(indices => indices.some(i => days[i].seen.includes(index)));
  const newestDay = at === undefined ? groups.findLastIndex(indices => !quiet(indices[0])) : passGroup(at);
  if (newestDay >= 0) open.add(newestDay);

  function row(tag: "button" | "p", picture: Element | undefined, date: string, satellite: string, found: string, unit: string, countOnly = false) {
    const node = element(tag), small = element("span", "", "small-outline");
    if (picture) small.append(picture);
    const name = element("span", satellite, "who"), result = element("span", found, "count");
    result.append(" ", element("span", unit, countOnly ? "sr-only" : ""));
    node.append(small, timeOf(date), name, result);
    return node;
  }
  function fill(i: number) {
    const list = lists[i].querySelector("div")!;
    if (list.childElementCount) return;
    const indices = groups[i];
    for (const index of indices) {
      const day = days[index];
      if (indices.length > 1) list.append(element("b", day.name, "quiet-date"));
      const daily = counts[index];
      const shown = (value: number | null) => value === null ? "–" : formatCount(value);
      const totals = element("p", `Here ${shown(daily.here)} · Nearby ${shown(daily.nearby)} · None ${shown(daily.none)}`, "sr-only");
      totals.dataset.passTotals = "";
      list.append(totals);
      const none = () => element("span", "No outline", "sr-only");
      const sightings = day.seen.map(index => {
        const pass = passes[index];
        const node = row(canDraw ? "button" : "p", thumbnail(pass) ?? none(), pass.date, satelliteOf(pass),
          pass.count == null ? "Not known" : formatCount(pass.count), pass.count === 1 ? "hotspot" : "hotspots", true);
        if (node instanceof HTMLButtonElement) {
          node.type = "button";
          node.dataset.pass = String(index);
          node.onclick = () => { choose(index); showMap(); };
        }
        return { date: pass.date, node };
      });
      const without = day.later.map(({ date, satellite, beside }) => {
        const node = beside ? row("p", undefined, date, satellite, "Heat", "nearby") : row("p", undefined, date, satellite, "No", "hotspot");
        node.classList.add("is-later");
        node.classList.toggle("is-beside", Boolean(beside));
        return { date, node };
      });
      const heard = day.scans.slice(0, 1).map(date => ({ date, node: row("p", none(), date, "Meteosat-9",
        formatCount(day.scans.length), day.scans.length === 1 ? "scan" : "scans") }));
      const lines = [...sightings, ...without, ...heard].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
      list.append(...lines.map(({ node }) => node));
      if (!lines.length) list.append(element("p", "No pass listed", "quiet-date"));
      if (!quiet(index) && without.length) {
        const rest = element("button", `See ${plural(without.length, "later pass", "later passes")}`, "more rest");
        rest.type = "button";
        rest.onclick = () => {
          laterOpen.add(i);
          update();
          const first = without[0].node;
          first.tabIndex = -1;
          first.focus({ preventScroll: true });
        };
        list.append(rest);
      }
    }
  }

  /** A pass chosen below the map brings it back only when it is off-screen. */
  function showMap() {
    if (!matchMedia("(width < 960px)").matches) return;
    const canvas = stage.querySelector("[data-canvas]")!;
    const { top, bottom } = canvas.getBoundingClientRect();
    if (top < innerHeight && bottom > 0) return;
    canvas.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  function choose(index?: number) {
    if (index !== undefined && !passes[index]) return;
    at = index;
    if (index !== undefined) open.add(passGroup(index));
    update();
  }
  function update() {
    groups.forEach((indices, i) => {
      const shown = all || indices.at(-1)! >= days.length - mostDays || (at !== undefined && passGroup(at) === i);
      if (open.has(i)) fill(i);
      const short = !quiet(indices[0]) && !laterOpen.has(i);
      for (const row of lists[i].querySelectorAll<HTMLElement>(".is-later")) row.hidden = short;
      const rest = lists[i].querySelector<HTMLElement>(".rest");
      if (rest) rest.hidden = !short;
      rows[i].hidden = !shown;
      lists[i].hidden = !shown || !open.has(i);
      buttons[i].setAttribute("aria-expanded", String(open.has(i)));
    });
    for (const button of grid.querySelectorAll<HTMLElement>("[data-pass]")) button.setAttribute("aria-pressed", String(Number(button.dataset.pass) === at));
    const full = open.size === groups.length && groups.every((indices, i) => quiet(indices[0]) || laterOpen.has(i) || !days[indices[0]].later.length);
    const count = passes.length + later.length;
    every.textContent = count === 1 ? (full ? "Hide the pass" : "See the pass") : full ? "Hide the passes" : `See all ${formatCount(count)} passes`;
    every.setAttribute("aria-expanded", String(full));
    if (!canDraw) return;
    back.setAttribute("aria-disabled", String(at === 0));
    next.setAttribute("aria-disabled", String(at === passes.length - 1));
    reset.setAttribute("aria-pressed", String(at === undefined));
    if (at !== undefined) {
      const pass = passes[at];
      label.replaceChildren(element("b", `${dayName(pass.date)}, ${clockTime(pass.date)} IST`),
        element("small", `${satelliteOf(pass)} · ${!pass.outline ? "no outline from this pass"
          : pass.count == null ? "hotspots not known" : plural(pass.count, "hotspot")} · Pass ${at + 1} of ${passes.length}`));
    } else label.replaceChildren(element("b", "All passes"), element("small", plural(passes.length, "pass", "passes")));
    if (drawn !== at) {
      drawn = at;
      show(at === undefined ? undefined : passes[at]);
    }
  }
  every.onclick = () => {
    if (every.getAttribute("aria-expanded") === "true") { open.clear(); laterOpen.clear(); }
    else { all = true; groups.forEach((_, i) => { open.add(i); laterOpen.add(i); }); }
    update();
  };
  back.onclick = () => choose(at === undefined ? newestPass : at - 1);
  next.onclick = () => choose(at === undefined ? 0 : at + 1);
  reset.onclick = () => choose();
  update();
}
