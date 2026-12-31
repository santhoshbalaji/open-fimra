import type { FireGroup } from "../../lib/fire-map/publication";
import { formatCount } from "../../lib/numbers";
import { displayPlace, type Areas, type Place } from "../../lib/portal/areas";
import { copyLink } from "../copy";
import type { Seen } from "./day";

/** What to leave on the map. An empty value leaves everything. */
export interface Filters { large: boolean; again: boolean; satellite: string; heat: number; seen: number }
const kept = "fimra-map";
/** Parts of the address that belong to one visit, not to a person’s settings. */
const passing = ["hotspot", "fire", "alert", "view", "background", "tv", "tour", "near"];

export function readFilters(query: URLSearchParams): Filters {
  const number = (key: string) => { const value = Number(query.get(key)); return value > 0 && value < 1000 ? value : 0; };
  return { large: query.get("large") === "1", again: query.get("again") === "1", satellite: query.get("satellite")?.slice(0, 40) ?? "",
    heat: number("heat"), seen: number("seen") };
}

export const filterWords = ({ large, again, satellite, heat, seen }: Filters) => [
  large && "large fires", again && "seen more than once", satellite && `seen by ${satellite}`, heat && `${heat} MW or more`,
  seen && `seen in the last ${seen < 72 ? `${seen} hours` : `${seen / 24} days`}`,
].filter(word => typeof word === "string" && word !== "");

/** These filters ask what was seen in the chosen time. A group holds the answer for the week only. */
export const needsDay = ({ again, satellite, heat }: Filters) => again || Boolean(satellite) || heat > 0;

export const matches = ({ large, again, satellite, heat, seen }: Filters, group: FireGroup, cutoff: number, period: Seen = group) =>
  (!large || Boolean(group.large)) && (!again || period.passes > 1) && (!satellite || Boolean(period.satellites?.includes(satellite)))
  && (!heat || (period.frp_mw_max ?? 0) >= heat) && (!seen || cutoff - Date.parse(group.last) <= seen * 3_600_000);

function savedView(url: URL) {
  for (const key of [...url.searchParams.keys()]) {
    if (passing.includes(key) || key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
  }
  return url.search + url.hash;
}

/** Keep the settings in this browser. The address already holds all of them. */
export function remember() {
  try { localStorage.setItem(kept, savedView(new URL(location.href))); } catch { /* The address still has them. */ }
}

/** Open the map as this browser left it. A link with its own settings wins. */
export function recall() {
  if (location.search || location.hash) return;
  try {
    const saved = localStorage.getItem(kept);
    if (saved && /^[?#]/.test(saved)) history.replaceState(null, "", location.pathname + savedView(new URL(saved, location.href)));
  } catch { /* Start with the usual view. */ }
}

export function filterPanel(panel: HTMLElement, options: {
  areas: () => Areas;
  change: (filters: Filters) => void;
  choose: (place: Place | undefined) => void;
}) {
  const field = <T extends HTMLInputElement | HTMLSelectElement>(name: string) => panel.querySelector<T>(`[name=${name}]`)!;
  const large = field<HTMLInputElement>("large"), again = field<HTMLInputElement>("again");
  const [satellite, heat, seen, state, district] = ["satellite", "heat", "seen", "state", "district"].map(name => field<HTMLSelectElement>(name));
  const said = panel.querySelector<HTMLElement>("[data-filter-count]")!, more = panel.querySelector<HTMLDetailsElement>("[data-filter-more]")!;
  let districts: Place[] = [];
  let turn = 0;

  const option = ({ name, lgd_code }: Place) => new Option(displayPlace(name), lgd_code);
  const byName = (a: Place, b: Place) => a.name.localeCompare(b.name);
  panel.addEventListener("change", ({ target }) => {
    if (target === state) options.choose(options.areas().index.states.find(item => item.lgd_code === state.value));
    else if (target === district) {
      const found = districts.find(item => item.lgd_code === district.value);
      options.choose(found ? { ...found, state_lgd_code: state.value } : options.areas().index.states.find(item => item.lgd_code === state.value));
    } else if (target instanceof HTMLInputElement && target.name === "find") return;
    else options.change({ large: large.checked, again: again.checked, satellite: satellite.value,
      heat: Number(heat.value), seen: Number(seen.value) });
  });
  panel.querySelector("[data-copy-map]")!.addEventListener("click", () => void copyLink(location.href, said, "Link copied."));

  /** A value from a link may not be in the list yet. */
  function set(select: HTMLSelectElement, value: string, label: string) {
    if (value && ![...select.options].some(item => item.value === value)) select.add(new Option(label, value));
    select.value = value;
  }
  return {
    fill(groups: readonly FireGroup[]) {
      state.replaceChildren(new Option("All of India", ""), ...[...options.areas().index.states].sort(byName).map(option));
      const names = [...new Set(groups.flatMap(group => group.satellites ?? []))].sort();
      satellite.replaceChildren(new Option("Any", ""), ...names.map(name => new Option(name)));
      satellite.closest("label")!.hidden = !names.length;
    },
    show(filters: Filters) {
      large.checked = filters.large;
      again.checked = filters.again;
      set(satellite, filters.satellite, filters.satellite);
      set(heat, filters.heat ? String(filters.heat) : "", `${filters.heat} MW or more`);
      set(seen, filters.seen ? String(filters.seen) : "", `${filters.seen} hours`);
      // A choice that is in use is never out of sight.
      if (filters.satellite || filters.heat) more.open = true;
    },
    /** Follow a place chosen on the map or in a list. */
    async showPlace(place: Place | undefined) {
      const current = ++turn;
      const code = place?.state_lgd_code ?? place?.lgd_code ?? "";
      const changed = state.value !== code || !districts.length;
      state.value = code;
      district.disabled = !code;
      if (changed) {
        const found = options.areas().index.states.find(item => item.lgd_code === code);
        const next = found ? await options.areas().districts(found) : [];
        if (current !== turn) return;
        districts = [...next].sort(byName);
        district.replaceChildren(new Option("All districts", ""), ...districts.map(option));
      }
      district.value = place?.state_lgd_code ? place.lgd_code : "";
    },
    /** Name both numbers, and say why they differ: the map counts marks and the panel counts possible fires. */
    count(shown: readonly FireGroup[], all: number, fires: number) {
      const steady = shown.filter(group => group.steady).length, shared = shown.length - steady - fires;
      said.textContent = [`${formatCount(shown.length)} of ${formatCount(all)} marks shown, ${formatCount(fires)} possible ${fires === 1 ? "fire" : "fires"}.`,
        steady && `${formatCount(steady)} ${steady === 1 ? "mark is" : "marks are"} steady heat.`,
        shared && `${formatCount(shared)} ${shared === 1 ? "mark belongs" : "marks belong"} to a large fire already counted.`].filter(Boolean).join(" ");
    },
    silent(words: string) { said.textContent = words; },
  };
}
