import { listFires, type FireRow } from "../../lib/dossier/data";
import { patientFetch } from "../../lib/fire-map/patience";
import { openPublication, type FireGroup } from "../../lib/fire-map/publication";
import { formatCount } from "../../lib/numbers";
import { firePageHref } from "../../lib/pages";
import { displayPlace, pageAreas, words, type Areas, type Place } from "../../lib/portal/areas";
import { dateLabel, istDate, seasonLabel } from "../../lib/portal/charts";
import { element } from "../../lib/portal/dom";
import { sayWhenSlow } from "../../lib/slow";
import { ago, showCutoff } from "../cutoff";
import { choice, drawBig, fillRows, type Row } from "../draw";
import type { FireMapCanvas } from "./canvas";
import { nameFontReady, onTheme } from "./colours";
import { india, placeCard, roomAround, type Bounds, type Labels, type Mark } from "./view";

type LargeFire = FireRow & { season: number };
const dayMs = 86_400_000;
const recentDays = 3;
const pageSize = 10;

/** The year a season starts in. A season runs from 1 November. */
export function seasonOf(date: string) {
  const [year, month] = istDate(Date.parse(date)).split("-").map(Number);
  return month < 11 ? year - 1 : year;
}

/** The large fires of one season on a map, with the recent ones apart from the earlier ones. */
export function largeFires(root: HTMLElement, endpoint: string) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const seasonPick = part<HTMLSelectElement>("season"), statePick = part<HTMLSelectElement>("state");
  const phone = matchMedia("(width < 960px)");
  const day = (date: string) => dateLabel(istDate(Date.parse(date)));
  const count = (fire: LargeFire) => `${formatCount(fire.viirs_count)} hotspot${fire.viirs_count === 1 ? "" : "s"}`;
  const where = (fire: LargeFire) => fire.district_name ? displayPlace(fire.district_name) : "a district we could not name";
  const sameState = (fire: LargeFire, place: Place) => words(fire.state_name ?? "").join() === words(place.name).join();
  let areas: Areas | undefined;
  let fires: LargeFire[] = [];
  let labels: Labels | undefined;
  let cutoff = 0, current = 0, season = 0, limit = pageSize;
  let state: Place | undefined;
  let fire: LargeFire | undefined;
  let order = "new";
  let canvas: FireMapCanvas | undefined;

  const isRecent = (item: LargeFire) => cutoff - Date.parse(item.last_seen) <= recentDays * dayMs;
  const shown = () => fires.filter(item => item.season === season && (!state || sameState(item, state)));
  /** An old fire shows its date. */
  const seen = (item: LargeFire) => cutoff - Date.parse(item.last_seen) < 14 * dayMs ? ago(item.last_seen) : day(item.last_seen);

  function address(push: boolean) {
    const url = new URL(location.href);
    const set = (key: string, value: string | false | undefined) => { if (value) url.searchParams.set(key, value); else url.searchParams.delete(key); };
    set("season", season !== current && String(season));
    set("state", state?.lgd_code);
    set("fire", fire?.id);
    if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
  }
  function readAddress() {
    const query = new URLSearchParams(location.search);
    fire = fires.find(item => item.id === query.get("fire"));
    const wanted = fire?.season ?? Number(query.get("season"));
    season = [...seasonPick.options].some(option => option.value === String(wanted)) ? wanted : current;
    state = areas?.index.states.find(item => item.lgd_code === query.get("state"));
  }

  const row = (item: LargeFire): Row => ({ label: where(item), count: item.viirs_count, choose: () => choose(item, true),
    note: state ? seen(item) : `${item.state_name ? displayPlace(item.state_name) + ", " : ""}${seen(item)}` });
  function showList() {
    const all = shown(), running = season === current;
    const recent = all.filter(isRecent).sort((a, b) => b.last_seen.localeCompare(a.last_seen));
    const past = all.filter(item => !isRecent(item)).sort((a, b) =>
      (order === "big" ? b.viirs_count - a.viirs_count : 0) || b.last_seen.localeCompare(a.last_seen));
    const name = state ? displayPlace(state.name) : "India";
    seasonPick.value = String(season);
    statePick.value = state?.lgd_code ?? "";
    drawBig(part("count"), formatCount(all.length));
    part("unit").textContent = `large possible fire${all.length === 1 ? "" : "s"} ${running ? "this season" : `in ${seasonLabel(season)}`}`;
    part("status").textContent = `${name}: ${formatCount(all.length)} ${part("unit").textContent}`;
    document.title = `${state ? `Large fires in ${name}` : "Large fires"} | Open FIMRA`;
    part("recent-section").hidden = !running;
    part("none").hidden = recent.length > 0;
    fillRows(part("recent"), recent.map(row));
    part("past-title").textContent = running ? "Earlier this season" : `All of ${seasonLabel(season)}`;
    part("past-section").hidden = !past.length;
    fillRows(part("past"), past.slice(0, limit).map(row));
    part("more").hidden = past.length <= limit;
  }
  function showFire(item: LargeFire) {
    part("fire-title").textContent = `Large possible fire in ${where(item)}`;
    part("fire-state").textContent = item.state_name ? displayPlace(item.state_name) : "";
    drawBig(part("fire-ago"), seen(item));
    part<HTMLAnchorElement>("fire-link").href = firePageHref(item.id);
    const facts = [["First seen", day(item.first_seen)], ["Last seen", day(item.last_seen)], ["VIIRS hotspots", formatCount(item.viirs_count)]];
    part("facts").replaceChildren(...facts.map(([label, value]) => {
      const line = element("div");
      line.append(element("dt", label), element("dd", value));
      return line;
    }));
    part("status").textContent = `${part("fire-title").textContent}, last seen ${seen(item)}`;
    document.title = `${part("fire-title").textContent} | Open FIMRA`;
  }

  function drawMarks() {
    // A full season has thousands of large fires, so its dots are smaller.
    const share = season === current ? 1 : 12;
    canvas?.setMarks(shown().flatMap((item): Mark[] => item.location ? [{ count: Math.max(1, item.viirs_count / share), age: isRecent(item) ? 0 : 3,
      group: { id: item.id, lon: item.location[0], lat: item.location[1] } as FireGroup }] : []), false);
    canvas?.choose(fire?.id ?? "");
    canvas?.setFocus(state ? `state-${state.lgd_code}` : "");
  }
  function render(push = false) {
    part("start").hidden = true;
    part("list-view").hidden = Boolean(fire);
    part("fire-view").hidden = !fire;
    showList();
    if (fire) showFire(fire);
    drawMarks();
    address(push);
  }
  const bounds = () => fire?.location ? roomAround([fire.location]) : state?.map_bounds ?? india;

  function choose(item: LargeFire | undefined, fromList = false) {
    fire = item;
    render(true);
    part("panel").scrollTop = 0;
    if (fromList) {
      canvas?.fit(bounds());
      part(item ? "fire-title" : "title").focus({ preventScroll: !phone.matches });
    }
  }
  function pick(nextSeason: number, nextState: Place | undefined) {
    const moved = nextState?.lgd_code !== state?.lgd_code || fire;
    [season, state, fire, limit] = [nextSeason, nextState, undefined, pageSize];
    render(true);
    if (moved) canvas?.fit(bounds());
  }

  const card = part("hover");
  function hover(what: string | null, x: number, y: number) {
    card.hidden = true;
    const [kind, code] = what?.split(" ") ?? [];
    let title: string | undefined, note = "";
    if (kind === "group") {
      const item = fires.find(({ id }) => id === code);
      if (item) { title = where(item); note = `${count(item)}, last seen ${seen(item)}`; }
    } else if (kind) title = (kind === "state" ? labels?.states : labels?.districts)?.find(([id]) => String(id) === code)?.[1];
    if (!title) return;
    card.replaceChildren(element("b", displayPlace(title)), ...(note ? [element("span", note)] : []));
    placeCard(card, part("stage"), x, y);
  }

  /** Where the map went when it started. The address can name a state or a fire that comes later. */
  let at: Bounds | undefined;
  function follow() {
    drawMarks();
    const wanted = bounds();
    if (canvas && areas && String(at) !== String(wanted)) canvas.fit(wanted, true);
    at = wanted;
  }

  /** Asks again for the parts of the map that did not load. */
  let mend: (() => void) | undefined;
  /** While the list has failed as well, its own message and button are enough. */
  function showTrouble() {
    part("trouble").hidden = !mend || !part("failed").hidden;
  }

  let starting: Promise<void> | undefined;
  async function startCanvas() {
    const { indiaMap } = openPublication(endpoint, location.href);
    const trouble = () => {
      mend = () => {
        canvas!.redraw();
        if (!labels) readNames().catch(trouble);
      };
      showTrouble();
    };
    async function readNames() {
      const response = await patientFetch((await indiaMap()).labels);
      if (!response.ok) throw new Error("Names unavailable");
      labels = await response.json() as Labels;
      canvas?.setLabels(labels);
    }
    const names = readNames();
    names.catch(() => { /* Said once the map is there. */ });
    const [{ makeMap }] = await Promise.all([import("./canvas"), nameFontReady()]);
    canvas = await makeMap(part("canvas"), indiaMap, {
      bounds: at = bounds(), hover, moved: () => {},
      mark: id => choose(fires.find(item => item.id === id)),
      place: code => {
        const next = areas?.index.states.find(item => item.lgd_code === code);
        if (next && (next.lgd_code !== state?.lgd_code || fire)) pick(season, next);
      },
      trouble,
    });
    part("tools").hidden = !areas;
    part("stage").dataset.ready = "";
    canvas.map.on("movestart", () => { card.hidden = true; });
    follow();
    onTheme(() => canvas!.setTheme());
    if (labels) canvas.setLabels(labels);
    names.catch(trouble);
  }

  async function openMap() {
    part("no-map").hidden = true;
    if (canvas) return;
    await (starting ??= startCanvas().catch(() => { part("no-map").hidden = false; }).finally(() => { starting = undefined; }));
  }
  part("start-again").addEventListener("click", () => void openMap());
  function mendMap() {
    const again = mend;
    mend = undefined;
    showTrouble();
    again?.();
  }
  part("trouble-retry").addEventListener("click", mendMap);

  let tries = 0;
  async function load() {
    part("failed").hidden = true;
    part("start").hidden = false;
    const done = sayWhenSlow(part("loading"));
    // The map does not wait for the fires.
    void openMap();
    mendMap();
    try {
      const [open, list] = await Promise.all([pageAreas(endpoint), listFires(tries++ > 0)]);
      const asOf = list.asOf ?? list.updatedAt;
      if (!asOf || !Number.isFinite(Date.parse(asOf))) throw new Error("The fire list has no time");
      areas = open;
      cutoff = Date.parse(asOf);
      showCutoff(part("cutoff"), asOf);
      fires = list.items.filter(item => item.tier === "large").map(item => ({ ...item, season: seasonOf(item.first_seen) }));
      current = seasonOf(asOf);
      const seasons = [...new Set([current, ...fires.map(item => item.season)])].sort((a, b) => b - a);
      seasonPick.replaceChildren(...seasons.map(year => new Option(year === current ? "This season" : seasonLabel(year), String(year))));
      statePick.replaceChildren(new Option("All of India", ""), ...[...open.index.states].sort((a, b) => a.name.localeCompare(b.name))
        .map(item => new Option(displayPlace(item.name), item.lgd_code)));
      readAddress();
      render();
      follow();
      part("tools").hidden = !canvas;
    } catch {
      part("start").hidden = true;
      part("failed").hidden = false;
      showTrouble();
    } finally {
      done();
    }
  }

  choice(part("order"), value => { order = value; limit = pageSize; showList(); });
  seasonPick.addEventListener("change", () => pick(Number(seasonPick.value), state));
  statePick.addEventListener("change", () => pick(season, areas?.index.states.find(item => item.lgd_code === statePick.value)));
  part("more").addEventListener("click", () => {
    const next = limit;
    limit += pageSize * 2;
    showList();
    part("past").querySelectorAll("button")[next]?.focus();
  });
  part("back").addEventListener("click", () => choose(undefined, true));
  part("retry").addEventListener("click", () => void load());
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-zoom]")) button.addEventListener("click", () => {
    if (button.dataset.zoom !== "india") canvas?.zoom(button.dataset.zoom === "in" ? 1 : -1);
    else if (state || fire) pick(season, undefined);
    else canvas?.fit(india);
  });
  addEventListener("popstate", () => {
    if (!areas) return;
    readAddress();
    render();
    canvas?.fit(bounds());
  });
  void load();
}
