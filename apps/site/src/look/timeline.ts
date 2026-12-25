import type { EventSummary } from "../lib/dossier/data";
import { extent, polygons } from "../lib/dossier/outline";
import type { PassRow } from "../lib/dossier/passes";
import { formatCount } from "../lib/numbers";
import { element, graphic } from "../lib/portal/dom";
import { clockTime, dayName, laterPasses, passDays, providerOf, satelliteOf, seenBy, spanWords, type PassDay } from "./passes-time";

const plural = (count: number, one: string, many = one + "s") => `${formatCount(count)} ${count === 1 ? one : many}`;
const timeOf = (date: string) => Object.assign(element("time", clockTime(date)), { dateTime: date });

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

/** One column for each day and one mark for each sighting. Choosing a sighting draws its outline on the map. */
export function showTimeline(side: HTMLElement, event: EventSummary, newestFirst: readonly PassRow[], show?: (pass?: PassRow) => void) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => side.querySelector<T>(`[data-${name}]`)!;
  const root = part("passes"), label = part("chosen"), toggle = part<HTMLButtonElement>("all-passes");
  const strip = part("days"), list = part("day-passes");
  const back = part<HTMLButtonElement>("earlier"), next = part<HTMLButtonElement>("later");
  const passes = [...newestFirst].reverse();
  const canDraw = Boolean(show) && passes.some(pass => pass.outline);
  root.hidden = !passes.length;
  label.hidden = !canDraw;
  toggle.hidden = !canDraw || passes.length === 1;
  if (!passes.length) return;

  const later = laterPasses(passes, event.dossier?.coverage?.not_seen_passes, event.dossier?.coverage?.beside_passes);
  const days = passDays(passes, later, event.dossier?.meteosat?.rows.map(row => row.observed_at));
  const span = Date.parse(passes.at(-1)!.date) - Date.parse(passes[0].date);
  part("seen").textContent = passes.length === 1 ? "Seen once" : `Seen ${formatCount(passes.length)} times in ${spanWords(span)}`;
  part("seen-by").textContent = seenBy(passes);
  part("steps").hidden = passes.length === 1;
  part("later-key").hidden = later.every(pass => pass.beside);
  part("beside-key").hidden = !later.some(pass => pass.beside);

  let at = passes.length - 1;
  // A first look with nothing drawn would say too little.
  let all = !passes[at].outline;

  const thumbnail = thumbnails(passes);
  const marks = new Map<number, HTMLElement>();
  const columns = days.map(day => {
    const button = element("button"), stack = element("span", "", "pass-marks");
    button.type = "button";
    stack.setAttribute("aria-hidden", "true");
    const beside = day.later.filter(pass => pass.beside).length, empty = day.later.length - beside;
    stack.append(...day.later.map(pass => element("i", "", pass.beside ? "later beside" : "later")), ...[...day.seen].reverse().map(i => {
      const mark = element("i", "", passes[i].outline || !canDraw ? "" : "bare");
      marks.set(i, mark);
      return mark;
    }));
    button.append(stack, element("span", day.short));
    button.setAttribute("aria-label", [day.name, day.seen.length ? `seen ${plural(day.seen.length, "time")}` : "not seen",
      empty ? `${plural(empty, "later pass", "later passes")} without a hotspot` : "",
      beside ? `${plural(beside, "later pass", "later passes")} with hotspots beside it` : ""].filter(Boolean).join(", "));
    button.onclick = () => day.seen.length ? choose(day.seen.includes(at) ? at : day.seen.at(-1)!) : open(day);
    return button;
  });
  strip.replaceChildren(...columns);
  strip.classList.toggle("is-long", days.length > 8);

  function row(tag: "button" | "p", picture: Element | undefined, date: string, satellite: string, count: string, unit: string, more = "") {
    const node = element(tag), small = element("span", "", "small-outline");
    if (picture) small.append(picture);
    const name = element("span", satellite, "who"), found = element("span", count, "count");
    name.append(element("small", [providerOf(satellite), more].filter(Boolean).join(" · ")));
    found.append(" ", element("small", unit));
    node.append(small, timeOf(date), name, found);
    return node;
  }
  function open(day: PassDay) {
    columns.forEach((column, i) => column.setAttribute("aria-pressed", String(days[i] === day)));
    const none = () => element("small", "No outline");
    const sightings = day.seen.map(i => {
      const pass = passes[i];
      const node = row(canDraw ? "button" : "p", thumbnail(pass) ?? none(), pass.date, satelliteOf(pass),
        pass.count == null ? "Not known" : formatCount(pass.count), pass.count === 1 ? "hotspot" : "hotspots");
      if (node instanceof HTMLButtonElement) {
        node.type = "button";
        node.setAttribute("aria-pressed", String(i === at && !all));
        node.onclick = () => { choose(i); list.querySelector<HTMLElement>("[aria-pressed=true]")?.focus({ preventScroll: true }); };
      }
      return { date: pass.date, node };
    });
    const without = day.later.map(({ date, satellite, beside }) => {
      const node = beside ? row("p", undefined, date, satellite, "Hotspots", "beside this fire")
        : row("p", undefined, date, satellite, "None", "hotspots");
      node.classList.add("is-later");
      node.classList.toggle("is-beside", Boolean(beside));
      return { date, node };
    });
    const scans = day.scans.slice(0, 1).map(date => ({ date, node: row("p", none(), date, "Meteosat-9",
      formatCount(day.scans.length), day.scans.length === 1 ? "scan with heat" : "scans with heat", "every 15 minutes") }));
    list.replaceChildren(...[...sightings, ...without, ...scans]
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).map(({ node }) => node));
  }

  function choose(index: number) { at = index; all = false; update(); }
  function update() {
    const pass = passes[at], day = days.findIndex(one => one.seen.includes(at));
    open(days[day]);
    for (const [i, mark] of marks) mark.classList.toggle("is-chosen", i === at && !all);
    // Scroll the days only, never the page.
    const column = columns[day];
    strip.scrollLeft = column.offsetLeft - strip.offsetLeft - (strip.clientWidth - column.offsetWidth) / 2;
    back.disabled = at === 0;
    next.disabled = at === passes.length - 1;
    toggle.textContent = all ? "Show one pass" : "Show all";
    const [title, more] = all && passes.length > 1
      ? [`All ${formatCount(passes.length)} passes`, dayName(passes[0].date) === dayName(passes.at(-1)!.date) ? dayName(passes[0].date)
        : `${dayName(passes[0].date)} to ${dayName(passes.at(-1)!.date)}`]
      : [`${dayName(pass.date)}, ${clockTime(pass.date)}`, `${satelliteOf(pass)} · ${!pass.outline ? "no outline from this pass"
        : pass.count == null ? "hotspots not known" : plural(pass.count, "hotspot")}`];
    label.replaceChildren(title, element("small", more));
    show?.(all ? undefined : pass);
  }
  back.onclick = () => choose(at - 1);
  next.onclick = () => choose(at + 1);
  toggle.onclick = () => { all = !all; update(); };
  update();
}
