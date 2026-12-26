import { ask } from "./again";
import { trackedFires } from "../components/fires/tracked-fires";
import { dossierEnabled } from "../lib/fire-map/config";
import type { FireGroup } from "../lib/fire-map/publication";
import { formatCount } from "../lib/numbers";
import { firePageHref, pageHref } from "../lib/pages";
import { collect, displayPlace, pageAreas, placeHref, preparePlaceLinks, type Areas, type Place, type Summary } from "../lib/portal/areas";
import { dailySeries, orderedSeasons } from "../lib/portal/charts";
import { element } from "../lib/portal/dom";
import { findPlace } from "../lib/portal/find-place";
import { placeKey } from "../lib/portal/place-key";
import { loadPanel } from "../lib/portal/panels";
import { stateNames } from "../lib/place-search";
import { drawBig, drawDays, drawMonths, fillPlaces, pages, timeChoice, type PlaceRow } from "./draw";
import { saveButton } from "./my-places";
import { showSteady, type Labels } from "./map/view";
import { marksPicture } from "./marks-picture";
import { readForecast } from "./forecast";
import { markTime, seenAgain, seenSince, type SeenAgain } from "./seen-again";
import { alertsFor, showOfficial } from "./official";
import { drawWeeks } from "./weeks";
import { times, type Time } from "./times";
import { compareSeasons } from "./numbers";
import { ago, showCutoff } from "./cutoff";

function showComparison(line: HTMLElement, current: number, previous: number) {
  const { change } = compareSeasons(current, previous);
  line.textContent = "This season: ";
  if (change === null) line.append(`${formatCount(current)}, against ${formatCount(previous)} on the same days last season.`);
  else if (!change) line.append(element("b", "about the same"), " as the same days last season.");
  else line.append(element("b", `${Math.abs(change)}% ${change < 0 ? "lower" : "higher"}`), " than the same days last season.");
  delete line.dataset.waiting;
}

async function showDistricts(section: HTMLElement, areas: Areas, state: Place, summary: Summary) {
  const districts = await areas.districts(state);
  const byCode = new Map(districts.map(district => [district.lgd_code, district]));
  const list = section.querySelector<HTMLElement>("[data-rows]")!;
  const more = section.querySelector<HTMLButtonElement>("[data-more]")!;
  const none = section.querySelector<HTMLElement>("[data-none]")!;
  let everyDistrict: { place: Place; summary: Summary }[] | null = null;
  let time: Time = times[0];
  const row = (place: Place, count: number): PlaceRow =>
    ({ label: displayPlace(place.name), href: placeHref(place) + (time === times[0] ? "" : "#" + time.key), count });
  function show(next: Time) {
    time = next;
    section.querySelector("[data-window]")!.textContent = time.words;
    const rows = everyDistrict
      ? everyDistrict.map(entry => row(entry.place, entry.summary.periods[time.period].map_detections))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      : (summary.top_areas?.[time.period] ?? []).slice(0, 10).flatMap(([code, count]) => {
        const place = byCode.get(code);
        return place ? [row(place, count)] : [];
      });
    fillPlaces(list, rows);
    none.hidden = rows.length > 0;
  }
  more.textContent = `See all ${districts.length} districts`;
  more.hidden = districts.length < 2;
  more.addEventListener("click", async () => {
    more.disabled = true;
    more.textContent = "Loading districts…";
    try {
      everyDistrict = await collect(districts, async place => ({ place, summary: await areas.summary(place) }));
      show(time);
      more.hidden = true;
      list.querySelector("a")?.focus();
    } catch {
      more.textContent = "Couldn’t load every district. Try again";
      more.disabled = false;
    }
  });
  section.hidden = false;
  return show;
}

/** List the fires seen more than once. A place without one in the last seven days has no list. */
function showFires(section: HTMLElement, endpoint: string, areas: Areas, place: Place) {
  const part = (name: string) => section.querySelector<HTMLElement>(`[data-${name}]`)!;
  const fill = pages(section, 10);
  let fires: SeenAgain[] | undefined;
  let time: Time = times[0];
  function show() {
    if (!fires) return;
    const { words } = markTime(time);
    const seen = seenSince(fires, Date.parse(areas.version.snapshot.map_as_of), time);
    part("total").textContent = !seen.length ? `None in the ${words}. A low number never means there is no fire.`
      : `${formatCount(seen.length)} possible ${seen.length === 1 ? "fire" : "fires"} in forest or tree cover, last seen in the ${words}. The number is hotspots.`
        + (time.key === "season" ? " This list does not reach back to the start of the season." : "");
    fill(seen.map(fire => ({
      label: displayPlace(fire.districtName ?? place.name),
      detail: `${fire.large ? "Large, last" : "Last"} seen ${ago(new Date(fire.last).toISOString())}`,
      href: firePageHref(fire.id), count: fire.hotspots,
    })));
    (part("all-fires") as HTMLAnchorElement).href = pageHref("dossier") + (time === times[0] ? "" : "#" + time.key);
  }
  void loadPanel(section, "again", async () => {
    try {
      const [groups, listed] = await Promise.all([areas.version.fireGroups("groups"), trackedFires(endpoint, "listing")]);
      fires = seenAgain(groups, listed).filter(fire => (place.state_lgd_code ? fire.district : fire.state) === place.lgd_code);
      section.hidden = !seenSince(fires, Date.parse(areas.version.snapshot.map_as_of), times[1]).length;
      show();
    } catch (error) {
      section.hidden = false;
      throw error;
    }
  });
  return (next: Time) => { time = next; show(); };
}

/** Read the forecast at the point where the map writes the name of the district. */
async function districtForecast({ version }: Areas, code: string) {
  const { labels } = await version.indiaMap();
  const response = await fetch(labels);
  if (!response.ok) throw new Error("Names are unavailable");
  const middle = (await response.json() as Labels).districts.find(([id]) => String(id) === code);
  return middle ? version.forecastAt(middle[2], middle[3]) : null;
}

export function placeBoard(board: HTMLElement, endpoint: string) {
  const query = new URLSearchParams(location.search);
  const path = board.dataset.path || query.get("place") || query.get("districts");
  const legacy = query.get("state");
  const part = (name: string) => board.querySelector<HTMLElement>(`[data-${name}]`)!;
  if (!board.dataset.path) part("name").textContent = stateNames.find(name => name === legacy) ?? "Place";
  board.hidden = false;
  void loadPanel(board, "place", async content => {
    const areas = await pageAreas(endpoint);
    const [found] = await Promise.all([findPlace(areas, path, legacy), preparePlaceLinks()]);
    if (!found) {
      part("missing").hidden = false;
      return;
    }
    const { place, state } = found;
    const isDistrict = Boolean(place.state_lgd_code);
    const name = displayPlace(place.name);
    part("name").textContent = name;
    document.title = `${name} | Open FIMRA`;
    const back = board.querySelector<HTMLAnchorElement>("[data-back]")!;
    const above = back.href = isDistrict ? placeHref(state) : pageHref("places");
    back.querySelector("span")!.textContent = isDistrict ? displayPlace(state.name) : "States";
    showCutoff(part("cutoff"), areas.index.as_of);
    saveButton(board.querySelector<HTMLButtonElement>("[data-save]")!, areas, place);

    const summary = await areas.summary(place);
    const markDays = drawDays(part("days"), dailySeries(summary, areas));
    part("season-count").textContent = formatCount(summary.periods.season_to_date.map_detections);
    const updateDistricts = isDistrict ? null : await showDistricts(part("districts"), areas, state, summary);
    let groups: FireGroup[] = [];
    let showLine = () => {};
    void areas.version.fireGroups("groups").then(found => { groups = found; showLine(); }, () => { /* The count is complete without it. */ });
    const map = board.querySelector<HTMLAnchorElement>("[data-map]")!;
    const code = place.lgd_code;
    part("observations").hidden = false;
    void ask(board, "official", async () => {
      const [items, districts] = await Promise.all([areas.version.officialAlerts("alerts"), areas.districts(state)]);
      const section = part("official");
      showOfficial(section, alertsFor(items, place), districts);
      if (!section.hidden && location.hash === "#official") section.scrollIntoView();
      return section;
    });
    if (isDistrict) void ask(board, "forecast", () => readForecast(board, () => districtForecast(areas, code)));
    const updatePicture = marksPicture(part("map-picture"), areas, place.map_bounds && {
      bounds: place.map_bounds, focus: `${isDistrict ? "district" : "state"}-${code}`, names: isDistrict ? "all" : code,
      inside: ({ group }) => (isDistrict ? group.district_lgd_code : group.state_lgd_code) === code,
    });
    const updateFires = dossierEnabled ? showFires(part("fires"), endpoint, areas, place) : undefined;
    timeChoice(content, time => {
      const { map_detections: tree, all_land_detections: all } = summary.periods[time.period];
      back.href = above + (time === times[0] ? "" : "#" + time.key);
      drawBig(part("count"), formatCount(tree));
      showLine = () => showSteady(part("steady-line"), groups, time, tree, place);
      showLine();
      part("unit").textContent = `${tree === 1 ? "hotspot" : "hotspots"} in forest or tree cover`;
      part("caution").hidden = tree > 0;
      part("other").textContent = formatCount(all - tree);
      map.href = pageHref("map") + (time.key === "24h" ? "" : `?window=${time.key}`) + `#place=${placeKey(place)}`;
      updatePicture(time, map.href);
      markDays(time);
      updateDistricts?.(time);
      updateFires?.(time);
    });

    void loadPanel(content, "months", async section => {
      const seasons = orderedSeasons(await areas.seasons());
      const counts = await Promise.all(seasons.slice(0, 3).map(async national => ({ national, bins: await areas.areaSeason(place, national) })));
      drawMonths(section, counts, areas);
      drawWeeks(part("weeks-section"), counts, areas);
      const comparison = counts[0]?.bins.comparison;
      const line = part("comparison");
      if (comparison && counts[0].national.coverage.comparison.matched_days) {
        showComparison(line, comparison.viirs_map_detections, comparison.previous_viirs_map_detections);
      } else line.hidden = true;
    });
  });
}
