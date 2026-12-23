import { listFires, type FireRow } from "../lib/dossier/data";
import { formatCount } from "../lib/numbers";
import { firePageHref, pageHref } from "../lib/pages";
import { dossierPublication } from "../lib/fire-map/config";
import { displayPlace, pageAreas, words as terms } from "../lib/portal/areas";
import { istDate, plusDays } from "../lib/portal/charts";
import { element, link } from "../lib/portal/dom";
import { loadPanel } from "../lib/portal/panels";
import { ago, showCutoff } from "./cutoff";
import { marksPicture } from "./marks-picture";
import { india } from "./map/view";
import { drawBig, drawDays, fillPlaces, timeChoice, type PlaceRow } from "./draw";

const calendar = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" });
const month = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", month: "long", year: "numeric" });
const newest = (a: FireRow, b: FireRow) => Date.parse(b.last_seen) - Date.parse(a.last_seen) || a.id.localeCompare(b.id);
const stateName = (fire: FireRow) => fire.state_name ? displayPlace(fire.state_name) : "State unavailable";

/** The first of November before a date, in India. */
export function seasonStart(cutoff: string) {
  const [year, monthOfYear] = istDate(Date.parse(cutoff)).split("-").map(Number);
  return `${year - Number(monthOfYear < 11)}-11-01`;
}

/** How many of these fires were first seen on each day, up to the day of the cutoff. */
export function newFires(fires: readonly FireRow[], cutoff: string) {
  const counts = new Map<string, number>();
  for (const fire of fires) {
    const day = istDate(Date.parse(fire.first_seen));
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const days: [string, number][] = [];
  const last = istDate(Date.parse(cutoff));
  for (let day = seasonStart(cutoff); day <= last; day = plusDays(day, 1)) days.push([day, counts.get(day) ?? 0]);
  return days;
}

/** Show a long list a part at a time. */
function pages(section: HTMLElement, size: number, shown?: (count: number, all: number) => void) {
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

function showLarge(section: HTMLElement, large: readonly FireRow[]) {
  const form = section.querySelector("form")!;
  const search = section.querySelector("input")!;
  const state = section.querySelector("select")!;
  const status = section.querySelector<HTMLElement>("[data-shown]")!;
  if (!large.length) {
    section.hidden = true;
    return;
  }
  section.querySelector("[data-large-count]")!.textContent = formatCount(large.length);
  section.querySelector("[data-large-since]")!.textContent =
    month.format(Math.min(...large.map(fire => Date.parse(fire.first_seen))));
  const names = [...new Set(large.map(stateName))].sort((a, b) => a.localeCompare(b));
  state.append(...names.map(name => new Option(name)));
  const fill = pages(section, 10, (count, all) => {
    status.textContent = all ? `Showing ${formatCount(count)} of ${formatCount(all)}.` : "No large fire matches.";
  });
  const show = () => {
    const id = search.value.trim().toUpperCase();
    const typed = terms(search.value);
    fill(large.filter(fire => (!state.value || stateName(fire) === state.value) &&
      (id.startsWith("IN-") ? fire.id.startsWith(id)
        : typed.every(term => terms(fire.district_name ?? "").some(word => word.startsWith(term)))))
      .map(fire => ({
        label: fire.district_name ?? "District unavailable",
        detail: `${stateName(fire)} · ${calendar.format(new Date(fire.last_seen))}`,
        href: firePageHref(fire.id), count: fire.viirs_count,
      })));
  };
  form.addEventListener("submit", event => event.preventDefault());
  form.addEventListener("input", show);
  show();
}

export function firesBoard(board: HTMLElement) {
  const part = (name: string) => board.querySelector<HTMLElement>(`[data-${name}]`)!;
  board.hidden = false;
  let tries = 0;
  void loadPanel(board, "fires", async content => {
    const { items, asOf, updatedAt } = await listFires(tries++ > 0);
    const cutoff = asOf ?? updatedAt;
    if (!cutoff || !Number.isFinite(Date.parse(cutoff))) throw new Error("The fire list has no time");
    showCutoff(part("cutoff"), cutoff);
    const fires = [...items].sort(newest);
    const days = newFires(fires, cutoff);
    const markDays = drawDays(part("days"), days, "New fires each day");
    part("season-count").textContent = formatCount(days.reduce((sum, [, count]) => sum + count, 0));
    const list = part("list-title").closest("section")!;
    const fill = pages(list, 20);
    const map = board.querySelector<HTMLAnchorElement>("[data-map]")!;
    const updatePicture = marksPicture(part("map-picture"), pageAreas(dossierPublication), { bounds: india, districts: false });
    timeChoice(content, time => {
      const start = time.key === "season" ? Date.parse(seasonStart(cutoff) + "T00:00:00+05:30")
        : Date.parse(cutoff) - time.days * 86_400_000;
      const seen = fires.filter(fire => Date.parse(fire.last_seen) >= start);
      const words = time.key === "season" ? "seen this season" : `seen in the ${time.words}`;
      const large = seen.filter(fire => fire.tier === "large");
      drawBig(part("count"), formatCount(seen.length));
      part("unit").textContent = (seen.length === 1 ? "fire" : "fires") + " " + words;
      const note = part("large");
      note.replaceChildren(element("b", `${formatCount(large.length)} ${large.length === 1 ? "is" : "are"} large`));
      if (large.length === 1 && large[0].district_name) {
        const place = link(`${large[0].district_name}, ${stateName(large[0])}`, firePageHref(large[0].id));
        place.dataset.proseLink = "";
        note.append(", in ", place);
      }
      note.append(".");
      note.hidden = !large.length;
      part("list-title").textContent = "S" + words.slice(1);
      fill(seen.map(fire => ({
        label: fire.district_name ?? "District unavailable",
        detail: `${stateName(fire)} · ${fire.tier === "large" ? "Large · " : ""}${ago(fire.last_seen)}`,
        href: firePageHref(fire.id), count: fire.viirs_count,
      })));
      part("none").hidden = seen.length > 0;
      markDays(time);
      map.href = pageHref("map") + (time.key === "24h" ? "" : `?window=${time.key}`);
      const ids = new Set(seen.map(fire => fire.id));
      updatePicture(time, map.href, group => ids.has(group.event ?? ""));
    });
    showLarge(part("large-fires"), fires.filter(fire => fire.tier === "large"));
  });
}
