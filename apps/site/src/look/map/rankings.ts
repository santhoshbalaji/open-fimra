import type { FireGroup } from "../../lib/fire-map/publication";
import { collect, displayPlace, type Areas, type Period, type Place, type Summary } from "../../lib/portal/areas";
import { element } from "../../lib/portal/dom";
import { placeByCode, placeKey } from "../../lib/portal/place-key";
import { fillRows, type Row } from "../draw";
import { savedCodes } from "../my-places";
import { validCount, type Part } from "./panel";
import { inArea } from "./view";

export interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }
interface View {
  areas: Areas;
  states?: StateCounts;
  place?: Place;
  period: Period;
  other: boolean;
  summary: Summary;
  matches?: FireGroup[];
  groups: Row[];
  zero: boolean;
}

export function total(summary: Summary, period: Period, other: boolean) {
  const counts = summary.periods[period];
  const tree = counts?.map_detections, all = counts?.all_land_detections;
  if (!validCount(tree)) return;
  return other ? validCount(all) && all >= tree ? all - tree : undefined : tree;
}

/** A wall screen has room for one more row. */
const limit = () => document.documentElement.dataset.tv === undefined ? 5 : 6;
const order = (a: Row, b: Row) => b.count! - a.count! || a.label.localeCompare(b.label);

/** Use the summaries for hotspot counts. Filtered counts instead describe
 * matching possible fires, including on saved rows and outside the top five. */
export function rankings(part: Part, choose: (place: Place) => void, highlight: (place?: Place) => void,
  readStates: () => Promise<StateCounts | undefined>, choosePark: (slug: string) => void) {
  const section = part("list-section"), title = part("list-title"), selector = part("place-tabs");
  const results = part("ranking"), list = part("rows"), message = part("none"), more = part("more"), mine = part("mine");
  const tabs = [...selector.querySelectorAll("button")];
  const [districts, states, saved] = tabs;
  let tab = districts;
  let turn = 0;
  let view: View;
  let expanded = false;
  let failed = false;

  function select(next: HTMLButtonElement) {
    tab = next;
    expanded = false;
    void show();
  }
  for (const button of tabs) {
    button.onclick = () => select(button);
    button.onkeydown = event => {
      const choices = tabs.filter(item => !item.hidden);
      const i = choices.indexOf(button);
      const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: choices.length - 1 }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      const next = choices[(index + choices.length) % choices.length];
      next.focus();
      select(next);
    };
  }
  part("mine-add").onclick = () => document.querySelector<HTMLButtonElement>("[data-site-search] .search-field")?.click();
  more.onclick = async () => {
    if (!failed) expanded = true;
    else if (!view.states) {
      more.hidden = true;
      message.textContent = "Loading places…";
      const asked = view, found = await readStates();
      if (view !== asked) return;
      view.states = found;
    }
    void show(true);
  };

  async function rowsFor({ areas, states: directory, place, period, other, summary, matches, groups }: View) {
    const locations = new Map<Row, Place>();
    const row = (item: Place, count: number | undefined): Row => {
      if (!validCount(count)) throw new Error("Missing place count");
      const entry = { label: displayPlace(item.name), count, choose: () => choose(item) };
      locations.set(entry, item);
      return entry;
    };
    const countFor = async (item: Place) => row(item, matches
      ? matches.filter(group => inArea(group, item)).length : total(await areas.summary(item), period, other));
    let rows: Row[], size: number | undefined;
    if (place?.state_lgd_code) {
      rows = groups;
    } else if (place) {
      const items = (await areas.districts(place)).map(item => ({ ...item, state_lgd_code: place.lgd_code }));
      const top = summary.top_areas?.[period];
      if (other || matches || expanded || !top) {
        rows = (await collect(items, countFor)).filter(item => !matches || item.count).sort(order);
      } else {
        const byCode = new Map(items.map(item => [item.lgd_code, item]));
        size = items.length;
        rows = top.flatMap(([code, n]) => byCode.has(code) ? [row(byCode.get(code)!, n)] : []);
      }
    } else if (tab === saved) {
      const codes = savedCodes();
      const found = await collect(codes ?? [], async code => {
        if (code.startsWith("park:")) return;
        const item = await placeByCode(areas, code);
        return item && countFor(item);
      });
      rows = found.filter(item => item !== undefined);
      if (areas.version.snapshot.parks && codes?.some(code => code.startsWith("park:"))) {
        const { readSavedParks, savedParkRows } = await import("../saved-parks");
        const parks = await readSavedParks(areas.version);
        const reports = savedParkRows(parks, period === "last_24h" ? "24h" : period === "last_7d" ? "7d" : "season");
        rows.push(...reports.map(({ label, detail }, i) => ({ label, detail, choose: () => choosePark(parks[i].park.slug) })));
      }
    } else if (tab === states) {
      if (matches || other) rows = (await collect(areas.index.states, countFor)).filter(item => !matches || item.count).sort(order);
      else {
        if (!directory) throw new Error("Missing state directory");
        const column = directory.periods.indexOf(period);
        rows = directory.rows.map(([item, ...values]) => row(item, values[column])).sort(order);
      }
    } else if (matches) {
      const byCode = Map.groupBy(matches.filter(item => item.district_lgd_code),
        item => placeKey({ lgd_code: item.district_lgd_code!, state_lgd_code: item.state_lgd_code }));
      const ranked = [...byCode].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
      size = ranked.length;
      rows = await collect(expanded ? ranked : ranked.slice(0, limit()), async ([code, found]) => {
        const item = await placeByCode(areas, code);
        if (!item) throw new Error("District unavailable");
        return row(item, found.length);
      });
    } else {
      const top = summary.top_districts?.[period];
      if (!top) throw new Error("District counts unavailable");
      rows = top.map(([item, n]) => row(item, n));
    }
    return { rows, size: size ?? rows.length, locations };
  }

  async function show(focus = false) {
    const current = ++turn;
    const { place, matches, other, period, zero } = view;
    const district = place?.state_lgd_code;
    highlight();
    section.hidden = Boolean(place && zero && !view.groups.length || district && !view.groups.length);
    if (section.hidden) return;
    selector.hidden = Boolean(place);
    title.hidden = !place;
    title.textContent = district ? period === "season_to_date" ? "Map groups in the last 7 days" : "Where the heat is" : "Districts";
    part("list-unit").textContent = district ? "" : matches ? "Possible fires" : "Hotspots";
    districts.hidden = other;
    if (!place && other && tab === districts) tab = states;
    for (const button of tabs) {
      button.tabIndex = button === tab ? 0 : -1;
      button.setAttribute("aria-selected", String(button === tab));
    }
    if (place) {
      results.removeAttribute("role");
      results.removeAttribute("aria-labelledby");
      results.removeAttribute("tabindex");
    } else {
      results.setAttribute("role", "tabpanel");
      results.setAttribute("aria-labelledby", tab.id);
      results.tabIndex = 0;
    }
    mine.hidden = more.hidden = true;
    list.replaceChildren();
    message.hidden = false;
    message.textContent = "Loading places…";
    failed = false;
    try {
      const { rows, size, locations } = await rowsFor(view);
      if (current !== turn) return;
      const saving = !place && tab === saved;
      const visible = expanded ? rows : rows.filter(item => saving || item.count !== 0).slice(0, limit());
      fillRows(list, visible);
      list.classList.toggle("ranked", !district);
      list.querySelectorAll("button").forEach((button, i) => {
        const item = locations.get(visible[i]);
        if (!item) return;
        const label = button.querySelector("span")!;
        if (!place && item.state_name) label.append(element("small", displayPlace(item.state_name)));
        const bar = button.querySelector("i")!;
        const track = element("span", "", "track");
        button.querySelector("b")!.before(track);
        track.append(bar);
        const unit = matches ? "possible fire" : "hotspot";
        button.querySelector("b")!.append(element("span", ` ${unit}${visible[i].count === 1 ? "" : "s"}`, "sr-only"));
        button.onmouseenter = button.onfocus = () => highlight(item);
        button.onmouseleave = button.onblur = () => highlight();
      });
      mine.hidden = !saving;
      if (saving) mine.querySelector("p")!.textContent = savedCodes() === null ? "This browser does not allow saving."
        : rows.length ? "Saved on this device only." : "Open a state or district and choose “Save place”. Your list stays on this device.";
      const noun = district ? "groups" : saving ? "saved places" : !place && tab === states ? "states and territories" : "districts";
      more.textContent = `See all ${size} ${noun}`;
      more.hidden = expanded || size <= visible.length;
      message.hidden = saving || !!visible.length || zero;
      message.textContent = "No places listed for this time.";
      if (focus) list.querySelector("button")?.focus();
    } catch {
      if (current !== turn) return;
      failed = true;
      message.textContent = "Couldn’t load these places.";
      more.textContent = "Try again";
      more.hidden = false;
      if (focus) more.focus();
    }
  }
  return {
    clear() { turn++; section.hidden = true; highlight(); },
    show(next: View) {
      if (next.place !== view?.place || next.period !== view?.period || next.other !== view?.other || next.matches !== view?.matches) expanded = false;
      view = next;
      void show();
    },
  };
}
