import type { EventSummary } from "../lib/dossier/data";
import { extent, polygons } from "../lib/dossier/outline";
import type { PassRow } from "../lib/dossier/passes";
import { formatCount } from "../lib/numbers";
import { element, graphic, table } from "../lib/portal/dom";
import { stamp, type Newest } from "./newest";
import { clockTime, dayCounts, dayName, isCoarse, joinWords, passDays, providerOf, satelliteOf } from "./passes-time";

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
  show?: (pass?: PassRow) => void) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  const label = part("chosen"), reset = part<HTMLButtonElement>("all-passes"), stage = label.parentElement!;
  const back = part<HTMLButtonElement>("earlier"), next = part<HTMLButtonElement>("later"), every = part<HTMLButtonElement>("every-pass");
  const passes = [...newestFirst].reverse(), { later } = newest;
  const canDraw = Boolean(show) && passes.some(pass => pass.outline);

  const partial = event.dossier?.passes?.partial;
  const viirs = passes.filter(pass => !isCoarse(pass)).length, count = partial || !viirs ? event.pass_count_by_sensor.VIIRS : viirs;
  part("seen").textContent = `First seen ${stamp(event.first_seen, newest.ended)} · ${plural(event.viirs_count, "hotspot")}${
    count ? ` in ${plural(count, "pass", "passes")}` : ""}`;

  const coarse = new Map<string, number>();
  for (const pass of passes.filter(isCoarse)) coarse.set(satelliteOf(pass), (coarse.get(satelliteOf(pass)) ?? 0) + 1);
  const scans = event.dossier?.meteosat?.rows.map(row => row.observed_at);
  const others = [...[...coarse].map(([name, times]) => `${name} (${plural(times, "pass", "passes")})`),
    ...(scans?.length ? [`Meteosat-9 (${plural(scans.length, "scan")})`] : [])];

  const days = passes.length || later.length ? passDays(passes, later, scans) : [];
  const notes = [later.length ? "Nearby and None count only later passes. Nearby heat may be a different fire." : "",
    others.length ? `Here counts VIIRS passes. ${joinWords(others)} also saw heat here.` : "",
    partial ? "The oldest passes are not listed." : "", !newest.complete ? "Some later passes have no time, so they are not in the table." : "",
    !days.length ? "The passes of this fire are not listed." : ""];
  const note = part("passes-note");
  note.textContent = notes.filter(Boolean).join(" ");
  note.hidden = !note.textContent;
  part("days").hidden = part("times-note").hidden = !days.length;
  part("steps").hidden = !canDraw || passes.length < 2;
  every.hidden = days.length === 0;
  label.hidden = reset.hidden = true;
  if (!days.length) return;

  const newestPass = passes.length - 1;
  /** The pass the reader chose. Without one the map shows the newest over the earlier ones. */
  let at: number | undefined;
  const open = new Set<number>();
  let all = days.length <= mostDays;

  const thumbnail = thumbnails(passes);
  const counts = days.map(day => dayCounts(day, passes, event.last_seen, later.length > 0));
  const largest = Math.max(1, ...counts.map(row => row.hotspots ?? 0));
  const number = (value: number | null) => element("span", value === null ? "–" : formatCount(value), value ? "" : "quiet");
  const buttons = days.map((day, i) => {
    const button = element("button", day.name);
    button.type = "button";
    button.onclick = () => {
      if (open.delete(i)) return update();
      open.add(i);
      const drawn = day.seen.filter(index => passes[index].outline);
      if (canDraw && drawn.length) at = drawn.at(-1);
      update();
    };
    return button;
  });
  const grid = table("Satellite passes by day", ["Day", "Here", "Nearby", "None", "Hotspots here"], days.map((_, i) => {
    const { here, nearby, none, hotspots } = counts[i];
    const cell = element("span", "", "bar"), bar = element("i");
    bar.style.inlineSize = `${100 * (hotspots ?? 0) / largest}%`;
    bar.hidden = !hotspots;
    const track = element("span");
    track.append(bar);
    cell.append(track, number(hotspots));
    return [buttons[i], number(here), number(nearby), number(none), cell];
  }), [1, 2, 3, 4], { visuallyHideCaption: true });
  grid.classList.add("by-day");
  const rows = [...grid.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  const lists = rows.map((row, i) => {
    const holder = element("tr"), cell = element("td"), list = element("div", "", "passes");
    cell.colSpan = 5;
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", `Passes on ${days[i].name}`);
    cell.append(list);
    holder.append(cell);
    row.after(holder);
    return holder;
  });
  rows.at(-1)!.classList.add("is-newest");
  part("days").replaceChildren(grid);

  function row(tag: "button" | "p", picture: Element | undefined, date: string, satellite: string, found: string, unit: string, more = "") {
    const node = element(tag), small = element("span", "", "small-outline");
    if (picture) small.append(picture);
    const name = element("span", satellite, "who"), result = element("span", found, "count");
    name.append(element("small", [providerOf(satellite), more].filter(Boolean).join(" · ")));
    result.append(" ", element("small", unit));
    node.append(small, timeOf(date), name, result);
    return node;
  }
  function fill(i: number) {
    const day = days[i], list = lists[i].querySelector("div")!;
    if (list.childElementCount) return;
    const none = () => element("small", "No outline");
    const sightings = day.seen.map(index => {
      const pass = passes[index];
      const node = row(canDraw ? "button" : "p", thumbnail(pass) ?? none(), pass.date, satelliteOf(pass),
        pass.count == null ? "Not known" : formatCount(pass.count), pass.count === 1 ? "hotspot" : "hotspots");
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
      formatCount(day.scans.length), day.scans.length === 1 ? "scan with heat" : "scans with heat", "every 15 minutes") }));
    list.replaceChildren(...[...sightings, ...without, ...heard]
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).map(({ node }) => node));
  }

  /** On a phone the map is below the list. */
  function showMap() {
    const { top, bottom } = stage.getBoundingClientRect();
    if (top >= 0 && bottom <= innerHeight) return;
    stage.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  function choose(index?: number) { at = index; update(); }
  function update() {
    days.forEach((_, i) => {
      const shown = all || i >= days.length - mostDays;
      if (open.has(i)) fill(i);
      rows[i].hidden = !shown;
      lists[i].hidden = !shown || !open.has(i);
      buttons[i].setAttribute("aria-expanded", String(open.has(i)));
    });
    for (const button of grid.querySelectorAll<HTMLElement>("[data-pass]")) button.setAttribute("aria-pressed", String(Number(button.dataset.pass) === at));
    const full = open.size === days.length;
    const count = passes.length + later.length;
    every.textContent = count === 1 ? (full ? "Hide the pass" : "See the pass") : full ? "Hide the passes" : `See all ${formatCount(count)} passes`;
    every.setAttribute("aria-expanded", String(full));
    if (!canDraw) return;
    const now = at ?? newestPass;
    back.disabled = now === 0;
    next.disabled = now === newestPass;
    label.hidden = reset.hidden = at === undefined;
    if (at !== undefined) {
      const pass = passes[at];
      label.replaceChildren(`${dayName(pass.date)}, ${clockTime(pass.date)}`, element("small", `${satelliteOf(pass)} · ${!pass.outline ? "no outline from this pass"
        : pass.count == null ? "hotspots not known" : plural(pass.count, "hotspot")}`));
    }
    show?.(at === undefined ? undefined : passes[at]);
  }
  every.onclick = () => {
    if (open.size === days.length) open.clear();
    else { all = true; days.forEach((_, i) => open.add(i)); }
    update();
  };
  back.onclick = () => choose((at ?? newestPass) - 1);
  next.onclick = () => choose((at ?? newestPass) + 1);
  reset.onclick = () => { choose(); (next.disabled ? back : next).focus({ preventScroll: true }); };
  update();
}
