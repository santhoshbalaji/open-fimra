import { detailedPictureSource, sharpPictureSource } from "../../lib/credits";
import { detailedEnabled, dossierEnabled, satelliteEnabled, sharpEnabled } from "../../lib/fire-map/config";
import { detailedZoom } from "../../lib/fire-map/detailed";
import type { CellRow, FireGroup, HotspotFeature, OfficialAlert } from "../../lib/fire-map/publication";
import { boundsFromHash } from "../../lib/fire-map/map-links";
import { formatCount } from "../../lib/numbers";
import { firePageHref } from "../../lib/pages";
import { collect, displayPlace, openAreas, pageAreas, placeHref, preparePlaceLinks, type Areas, type Period, type Place, type Summary }
  from "../../lib/portal/areas";
import { dailySeries } from "../../lib/portal/charts";
import { element, link } from "../../lib/portal/dom";
import { placeByCode } from "../../lib/portal/find-place";
import { timeLabel } from "../../lib/timestamps";
import { ago, showCutoff } from "../cutoff";
import { choice, drawBig, drawDays, fillRows, type Row } from "../draw";
import { compareSeasons } from "../numbers";
import { times, type Time } from "../times";
import type { FireMapCanvas } from "./canvas";
import { nameFontReady, onTheme } from "./colours";
import { saveButton, myPlaces, readMine } from "../my-places";
import { openPublication } from "../../lib/fire-map/publication";
import { agency, coverage, inForce, officialLine, quoteOf } from "../official";
import { tvView } from "./tv";
import { filterPanel, filterWords, matches, readFilters, recall, remember, type Filters } from "./filters";
import { locate, nearestFire, wayTo, type Here } from "./near";
import { weekPlayer } from "./week";
import { ageAt, closeZoom, inArea, india, keyItem, noSeasonMarks, placeCard, popup, roomAround, showSteady, type Bounds, type Labels, type Mark } from "./view";

interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }
const shortList = 5;

export function fireMap(root: HTMLElement, endpoint: string) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const stage = part("stage");
  const filterButton = part("filters-button").querySelector("span")!;
  const panel = filterPanel(part("filters"), {
    areas: () => areas, change: setFilters, choose: next => void choosePlace(next),
  });
  const placeView = part("place-view"), groupView = part("group-view"), alertView = part("alert-view");
  const phone = matchMedia("(width < 960px)");
  let areas: Areas;
  let states: StateCounts;
  let groups: FireGroup[] = [];
  let groupOf = new Map<string, FireGroup>();
  let cutoff = 0;
  let canvas: FireMapCanvas | undefined;
  let labels: Labels | undefined;
  let time: Time = times[0];
  let land: "tree" | "other" = "tree";
  let place: Place | undefined;
  let group: FireGroup | undefined;
  let alerts: OfficialAlert[] = [];
  let alert: OfficialAlert | undefined;
  let everything = false;
  recall();
  let filters: Filters = readFilters(new URLSearchParams(location.search));
  /** "satellite" is the newest clear picture, "detailed" the older one from Esri. */
  let background = "";
  const readBackground = () => {
    const value = new URLSearchParams(location.search).get("background");
    background = satelliteEnabled && value === "satellite" || detailedEnabled && value === "detailed" ? value! : "";
  };
  readBackground();
  const closest = () => background && detailedEnabled ? detailedZoom : undefined;
  let pictureShown = false;
  let turn = 0;
  let ownMove = false;
  let here: Here | undefined;
  let herePlace = "";
  let playing = false;
  /** Places the TV view moves between: "top", or place codes. */
  let tour = "";
  let loadedAt = 0;

  const age = (date: string) => ageAt(cutoff, date);
  const layer = (name: string) => root.querySelector<HTMLInputElement>(`[name=${name}]`)!;
  const layerNames = ["steady", "trees", "districts", "alerts"];
  const steadyShown = () => layer("steady").checked;
  const isDistrict = (item: Place) => Boolean(item.state_lgd_code);
  const stateOf = (item: Place) => isDistrict(item) ? areas.index.states.find(state => state.lgd_code === item.state_lgd_code) : item;
  /** The season has no marks. Its lists still show where heat was seen this week. */
  const timedGroups = () => time.key === "24h" ? groups.filter(item => item.day) : groups;
  /** The filters choose between marks, so they need a time and a kind of land that has them. */
  const filtering = () => filterWords(filters).length > 0 && land === "tree" && time.key !== "season";
  const passes = (item: FireGroup) => (steadyShown() || !item.steady) && (!filtering() || matches(filters, item, cutoff));
  const matching = (area?: Place) => timedGroups().filter(item => passes(item) && (!area || inArea(item, area)));
  /** A hotspot newer than the groups has none. Only a filter leaves it out. */
  const pointPasses = (id: string) => { const item = groupOf.get(id); return item ? passes(item) : !filtering(); };
  const hotspots = (item: FireGroup) => time.key === "24h" ? item.day?.hotspots ?? 0 : item.hotspots;

  function address(push: boolean) {
    const url = new URL(location.href);
    const query = url.searchParams;
    const set = (key: string, value: string | false | undefined) => { if (value) query.set(key, value); else query.delete(key); };
    set("window", time.key !== "24h" && time.key);
    set("land", land === "other" && "other");
    set("background", background);
    set("large", filters.large && "1");
    set("again", filters.again && "1");
    set("satellite", filters.satellite);
    set("heat", filters.heat > 0 && String(filters.heat));
    set("seen", filters.seen > 0 && String(filters.seen));
    set("hide", layerNames.filter(name => !layer(name).checked).join(","));
    set("hotspot", group?.id);
    set("alert", alert?.id);
    const center = canvas?.map.getCenter();
    // Until the map is there, the view in the address is still to come.
    if (center || place || group || alert) set("view", !place && !group && !alert && center && canvas!.map.getZoom() > 6 &&
      [center.lng.toFixed(4), center.lat.toFixed(4), canvas!.map.getZoom().toFixed(2)].join(","));
    set("tv", tv.on() && "1");
    set("tour", tv.on() && tour);
    for (const old of ["hexagons", "age", "source", "confidence", "layers", "recurrence", "outlook", "metric"]) query.delete(old);
    url.hash = place ? `place=${place.lgd_code}` : "";
    if (url.href.replace(/#$/, "") !== location.href.replace(/#$/, "")) history[push ? "pushState" : "replaceState"](null, "", url);
    if (push && !tv.on()) remember();
  }

  const count = (summary: Summary) => {
    const { map_detections: tree, all_land_detections: all } = summary.periods[time.period];
    return land === "tree" ? tree : all - tree;
  };

  const placeRow = (item: Place, number: number): Row =>
    ({ label: displayPlace(item.name), count: number, choose: () => void choosePlace(item, true) });
  const mostFirst = (a: Row, b: Row) => b.count! - a.count! || a.label.localeCompare(b.label);

  function groupRow(item: FireGroup): Row {
    const number = hotspots(item);
    return { label: item.steady ? "Steady heat" : `${formatCount(number)} hotspot${number === 1 ? "" : "s"}`,
      note: ago(item.last), choose: () => chooseGroup(item, true) };
  }

  async function showList(current: number, summary: Summary) {
    const section = part("list-section"), title = part("list-title"), list = part("rows"), none = part("none");
    const more = part<HTMLButtonElement>("more");
    let rows: Row[] = [], total = 0, words = "";
    if (filtering()) {
      const found = matching(place);
      if (place && isDistrict(place)) {
        title.textContent = "Where the heat is";
        rows = found.map(groupRow);
        words = `See all ${rows.length}`;
      } else {
        title.textContent = `${place ? "Districts" : "States"} with the most`;
        const key = place ? "district_lgd_code" : "state_lgd_code";
        const places = place ? (await areas.districts(place)).map(item => ({ ...item, state_lgd_code: place!.lgd_code })) : areas.index.states;
        const totals = Map.groupBy(found.filter(item => !item.steady), item => item[key]);
        rows = places.flatMap(item => totals.has(item.lgd_code) ? [placeRow(item, totals.get(item.lgd_code)!.length)] : []).sort(mostFirst);
        words = `See all ${rows.length} ${place ? "districts" : "states and territories"}`;
      }
      total = rows.length;
    } else if (!place) {
      title.textContent = "States with the most";
      const column = states.periods.indexOf(time.period) + 1;
      if (land === "tree") rows = states.rows.map(([item, ...values]) => placeRow(item, values[column - 1])).sort(mostFirst);
      else rows = (await collect(areas.index.states, async item => placeRow(item, count(await areas.summary(item))))).sort(mostFirst);
      total = rows.length;
      words = `See all ${total} states and territories`;
    } else if (!isDistrict(place)) {
      title.textContent = "Districts with the most";
      const districts = await areas.districts(place);
      total = districts.length;
      words = `See all ${total} districts`;
      if (everything || land === "other") {
        rows = (await collect(districts, async item => placeRow(item, count(await areas.summary(item))))).sort(mostFirst);
      } else {
        const byCode = new Map(districts.map(item => [item.lgd_code, item]));
        rows = (summary.top_areas?.[time.period] ?? []).flatMap(([code, number]) =>
          byCode.has(code) ? [placeRow(byCode.get(code)!, number)] : []);
      }
      if (districts.length < 2) rows = [];
    } else {
      title.textContent = time.key === "season" ? "Where the heat is, last 7 days" : "Where the heat is";
      const area = place;
      if (land === "tree") rows = timedGroups().filter(item => inArea(item, area)).map(groupRow);
      total = rows.length;
      words = `See all ${total}`;
    }
    if (current !== turn) return;
    const shown = everything ? rows : rows.filter(row => row.count !== 0).slice(0, shortList);
    fillRows(list, shown);
    more.textContent = words;
    more.hidden = everything || total <= shown.length || !filtering() && place !== undefined && !isDistrict(place) && total < 2;
    none.hidden = shown.length > 0 || Boolean(place && isDistrict(place) && land === "other");
    section.hidden = !shown.length && none.hidden && more.hidden;
  }

  function showComparison(national: Awaited<ReturnType<Areas["season"]>>, bins: { comparison: typeof national.comparison }) {
    const line = part("comparison");
    const { comparison } = bins;
    if (!comparison || !national.coverage.comparison.matched_days) return;
    const { change, current, previous } = compareSeasons(comparison.viirs_map_detections, comparison.previous_viirs_map_detections);
    line.replaceChildren("This season: ", ...(change === null
      ? [`${formatCount(current)}, against ${formatCount(previous)} on the same days last season.`]
      : change === 0 ? [element("b", "about the same"), " as the same days last season."]
      : [element("b", `${Math.abs(change)}% ${change < 0 ? "lower" : "higher"}`), " than the same days last season."]));
    line.hidden = false;
  }

  async function showPlace() {
    const current = ++turn;
    placeView.hidden = false;
    groupView.hidden = alertView.hidden = true;
    const summary = await (place ? areas.summary(place) : areas.india());
    if (current !== turn) return;
    const name = place ? displayPlace(place.name) : "India";
    part("name").textContent = name;
    document.title = place ? `${name} on the fire map | Open FIMRA` : root.dataset.title!;
    const back = part("back");
    back.hidden = !place;
    const parent = place && isDistrict(place) ? stateOf(place) : undefined;
    back.querySelector("span")!.textContent = parent ? displayPlace(parent.name) : "India";
    const { map_detections: tree, all_land_detections: all } = summary.periods[time.period];
    const number = count(summary);
    drawBig(part("count"), formatCount(number));
    part("unit").textContent = `${number === 1 ? "hotspot" : "hotspots"} ${land === "tree" ? "in forest or tree cover" : "on other land"}`;
    part("status").textContent = `${name}: ${formatCount(number)} ${part("unit").textContent}, ${time.words}`;
    part("swap").hidden = filtering();
    part("swap").textContent = land === "tree" ? `${formatCount(all - tree)} more on other land` : `${formatCount(tree)} more in forest or tree cover`;
    showSteady(part("steady-line"), land === "tree" ? groups : [], time, number, place);
    showFilters();
    part("tv-line").textContent = [time.key === "season" ? "This season" : `The ${time.words}`,
      ...(filtering() ? [`only ${filterWords(filters).join(", ")}`] : [])].join(", ");
    if (filtering()) showMatches(name);
    const days = part("days-section");
    days.hidden = land === "other" || filtering();
    if (land === "tree") drawDays(part("days"), dailySeries(summary, areas))(time);
    const page = part<HTMLAnchorElement>("page");
    page.hidden = !place;
    if (place) {
      page.href = placeHref(place) + (time.key === "24h" ? "" : "#" + time.key);
      page.textContent = `Open the ${name} page`;
    }
    saveButton(part<HTMLButtonElement>("save"), place);
    showNear();
    void showMine(current);
    officialLine(part("official-line"), alerts, areas.index.states, place, item => void chooseAlert(item, true));
    const comparison = part("comparison");
    comparison.hidden = true;
    await showList(current, summary);
    if (land === "other" || filtering() || current !== turn) return;
    try {
      const national = await areas.season(String(areas.index.current_season));
      const bins = place ? await areas.areaSeason(place, national) : national;
      if (current === turn) showComparison(national, bins);
    } catch { /* The counts are complete without the comparison. */ }
  }

  function showFilters() {
    const words = filterWords(filters), line = part("filter-line");
    filterButton.textContent = words.length ? `Filters · ${words.length}` : "Filters";
    line.hidden = !words.length;
    line.querySelector("span")!.textContent = filtering() ? `Only ${words.join(", ")}`
      : "Your filters work with 24 hours and 7 days, in forest or tree cover.";
    if (land === "tree" && time.key !== "season") panel.count(matching(place).length, timedGroups().filter(item => !place || inArea(item, place)).length);
    else panel.silent("");
    void panel.showPlace(place).catch(() => { part("trouble").hidden = false; });
  }

  /** With filters on, the number counts the possible fires that match, not every hotspot. */
  function showMatches(name: string) {
    const found = matching(place), steady = found.filter(item => item.steady).length, fires = found.length - steady;
    drawBig(part("count"), formatCount(fires));
    part("unit").textContent = fires === 1 ? "possible fire matches" : "possible fires match";
    part("status").textContent = `${name}: ${formatCount(fires)} ${part("unit").textContent}, ${time.words}`;
    const line = part("steady-line");
    line.textContent = `${formatCount(steady)} steady heat ${steady === 1 ? "place also matches" : "places also match"}.`;
    line.hidden = !steady;
  }

  /** Name the closest possible fire while the panel shows the place the person is in. */
  function showNear() {
    const section = part("near");
    section.hidden = !here || place?.lgd_code !== herePlace;
    if (section.hidden) return;
    const { spot, within } = here!;
    part("near-words").textContent = `You are in ${displayPlace(place!.name)}`;
    const nearest = nearestFire(spot, groups);
    const rough = within > 5 ? `, give or take ${Math.round(within)} km` : "";
    fillRows(part("near-rows"), nearest ? [{ label: "Nearest possible fire in forest or tree cover",
      note: `${wayTo(spot, [nearest.lon, nearest.lat])}${rough}, seen ${ago(nearest.last)}`, choose: () => chooseGroup(nearest, true) }] : []);
  }

  async function showMine(current: number) {
    const section = part("mine");
    section.hidden = true;
    if (place || !myPlaces().length) return;
    const mine = await readMine(areas).catch(() => []);
    if (current !== turn || !mine.length) return;
    fillRows(part("mine-rows"), mine.map(({ place: item, summary }) => placeRow(item, count(summary))));
    section.hidden = false;
  }

  function showGroup() {
    ++turn;
    const item = group!;
    placeView.hidden = alertView.hidden = true;
    groupView.hidden = false;
    const where = item.district ? displayPlace(item.district) : item.state ? displayPlace(item.state) : "India";
    part("group-title").textContent = `${item.steady ? "Steady heat" : "Possible fire"} in ${where}`;
    part("group-state").textContent = item.district && item.state ? displayPlace(item.state) : "";
    drawBig(part("group-ago"), ago(item.last));
    part("group-note").textContent = item.steady ? "Heat seen in the same place many times. This may be an industrial site."
      : "Not confirmed. Only people on the ground can confirm a fire.";
    part("group-back").querySelector("span")!.textContent = place ? displayPlace(place.name) : "Back to the map";
    const facts: [string, string][] = [
      ["First seen", timeLabel(item.first)],
      ["Last seen", timeLabel(item.last)],
      ["Seen on", `${item.passes} satellite pass${item.passes === 1 ? "" : "es"}`],
      ["Hotspots", formatCount(item.hotspots)],
      ...(item.area_km2 ? [["Area of the satellite pixels", `${item.area_km2.toFixed(item.area_km2 < 10 ? 1 : 0)} sq km`] as [string, string]] : []),
      ["Tree cover", `${item.tree_cover_share}%`],
      ...(item.frp_mw_max !== undefined ? [["Highest heat output", `${item.frp_mw_max} MW`] as [string, string]] : []),
    ];
    part("facts").replaceChildren(...facts.map(([label, value]) => {
      const row = element("div");
      row.append(element("dt", label), element("dd", value));
      return row;
    }));
    part("outline-note").textContent = item.outline ? "Facts cover the last 7 days. The outline shows satellite pixels, not the burned edge."
      : "Facts cover the last 7 days. This sensor sees pixels about 1 km wide, so there is no outline.";
    const fire = part<HTMLAnchorElement>("fire");
    fire.hidden = !(dossierEnabled && item.event);
    if (item.event) fire.href = firePageHref(item.event);
    part("status").textContent = `${part("group-title").textContent}, last seen ${ago(item.last)}`;
    document.title = `${part("group-title").textContent} | Open FIMRA`;
    showCloser();
  }

  async function showAlert() {
    const current = ++turn, item = alert!;
    placeView.hidden = groupView.hidden = true;
    alertView.hidden = false;
    const covered = areas.index.states.filter(state => item.states.includes(state.lgd_code));
    part("alert-place").textContent = item.area;
    part("alert-back").querySelector("span")!.textContent = place ? displayPlace(place.name) : "Back to the map";
    part("alert-words").replaceChildren(quoteOf(item));
    const showFacts = (covers: string) => part("alert-facts").replaceChildren(...[
      ["Issued by", agency(item)], ["Issued on", timeLabel(item.sent)], ["In force until", timeLabel(item.expires)],
      ...(covers ? [["On the map", covers]] : []),
    ].map(([label, value]) => {
      const row = element("div");
      row.append(element("dt", label), element("dd", value));
      return row;
    }));
    showFacts(coverage(item, []));
    part<HTMLAnchorElement>("alert-source").href = item.url;
    part("alert-pages").replaceChildren(...covered.map(state => {
      const page = link(`Open the ${displayPlace(state.name)} page`, placeHref(state) + "#official");
      page.className = "more";
      return page;
    }));
    part("status").textContent = `Official pre-fire alert, ${item.area}`;
    document.title = `Official pre-fire alert, ${item.area} | Open FIMRA`;
    if (!item.shapes || !item.districts.length) return;
    const districts = (await Promise.all(covered.map(state => areas.districts(state)))).flat();
    if (current === turn) showFacts(coverage(item, districts));
  }

  /** Go to the shapes of an alert, or to its state when the agency sent none. */
  async function fitAlert(item: OfficialAlert) {
    const shapes = (await areas.version.officialAreas("areas").catch(() => undefined))?.get(item.id);
    if (alert !== item || !canvas) return;
    ownMove = true;
    canvas.fit(shapes ? roomAround(shapes.flat(2), .2)
      : areas.index.states.find(state => item.states.includes(state.lgd_code))?.map_bounds ?? india);
  }

  function chooseAlert(item: OfficialAlert, fromList = false) {
    group = undefined;
    layer("alerts").checked = true;
    render(true, item);
    part("panel").scrollTop = 0;
    if (fromList) alertView.querySelector("h1")!.focus({ preventScroll: !phone.matches });
    return fitAlert(item);
  }

  const groupBounds = (item: FireGroup) => roomAround(item.outline?.flat(2) ?? [[item.lon, item.lat]]);
  const showCloser = () => { part("closer").hidden = !canvas || canvas.map.getZoom() >= closeZoom; };

  /** Every change of the view closes an open alert, unless it says which one stays. */
  function render(push = false, open?: OfficialAlert) {
    alert = open;
    drawMarks();
    canvas?.setFocus(place ? `${isDistrict(place) ? "district" : "state"}-${place.lgd_code}` : "");
    canvas?.choose(group?.id ?? "");
    if (group) showGroup();
    else if (alert) void showAlert().catch(() => { part("trouble").hidden = false; });
    else {
      showPlace().then(() => { failed(false); }, () => failed(true));
    }
    address(push);
  }

  const inPlace = (point: HotspotFeature) => !place
    || (isDistrict(place) ? point.properties.district_lgd_code : point.properties.state_lgd_code) === place.lgd_code;
  const isSteady = (id: string) => Boolean(groupOf.get(id)?.steady);
  const week = weekPlayer(part("week"), {
    cutoff: () => cutoff,
    points: async () => {
      const [west, south, east, north] = place?.map_bounds ?? india;
      const points = await areas.version.weekPoints([Math.floor(west), Math.floor(south), Math.ceil(east), Math.ceil(north)].join(","));
      return points.filter(point => inPlace(point) && pointPasses(point.properties.hotspot_id));
    },
    draw: (points, before) => canvas?.setDay(points, before, isSteady),
    playing: on => {
      playing = on;
      if (!on) canvas?.setDay();
      drawMarks();
    },
  });

  // On a phone the player sits under the map. On a wide screen it would cover the south, so it goes in the panel.
  const placeWeek = () => phone.matches ? part("legend").after(part("week")) : part("days-section").before(part("week"));
  placeWeek();
  phone.addEventListener("change", placeWeek);

  function drawMarks() {
    week.offer(canvas && time.key === "7d" && land === "tree" && !group && !alert ? `${place?.lgd_code ?? "india"} ${choices()}` : "");
    const key = part("legend");
    if (playing) key.replaceChildren(keyItem("day", "This day"), keyItem("before", "The day before"),
      ...(steadyShown() ? [keyItem("steady", "Steady heat")] : []));
    else if (time.key === "season") key.replaceChildren(element("span", noSeasonMarks));
    else if (land === "other") key.replaceChildren(keyItem("few", "Few"), keyItem("many", "Many hotspots on other land"));
    else key.replaceChildren(keyItem("day", "Last 24 hours"), ...(time.key === "7d" ? [keyItem("days", "1–3 days"), keyItem("week", "3–7 days")] : []),
      ...(steadyShown() ? [keyItem("steady", "Steady heat")] : []));
    const official = alertsShown();
    if (official.some(item => item.shapes)) {
      const sign = keyItem("alert", "Official pre-fire alert");
      sign.dataset.official = "";
      key.append(sign);
    }
    if (layer("trees").checked && !pictureShown) key.append(keyItem("trees", "Tree cover"));
    if (here) key.append(keyItem("here", "You"));
    if (!canvas) return;
    const day = time.key === "24h";
    const marks: Mark[] = time.key === "season" || land === "other" ? [] : timedGroups().filter(passes)
      .map(item => ({ group: item, count: hotspots(item), age: age(item.last) }));
    canvas.setMarks(marks, day);
    void drawPoints();
    void drawCells();
    void drawAlerts(official);
  }

  /** The alerts are about the coming days, so they are not part of the week that plays. */
  const alertsShown = () => layer("alerts").checked && !playing ? alerts.filter(inForce) : [];
  let alertsDrawn = "";
  async function drawAlerts(items: readonly OfficialAlert[]) {
    const wanted = items.map(item => item.id).join();
    if (wanted === alertsDrawn) return;
    alertsDrawn = wanted;
    try {
      const shapes = items.length ? await areas.version.officialAreas("areas") : undefined;
      // The canvas knows an alert by its place in the full list, which does not change with the layers.
      if (wanted === alertsDrawn) canvas?.setAlerts(alerts.map(item => items.includes(item) && shapes?.get(item.id) || []));
    } catch {
      alertsDrawn = "";
      part("trouble").hidden = false;
    }
  }

  /** Everything that decides which marks show. */
  const choices = () => JSON.stringify([steadyShown(), filtering() && filters]);

  let pointView = "";
  async function drawPoints() {
    if (!canvas) return;
    const near = canvas.map.getZoom() >= closeZoom - .4 && land === "tree" && time.key !== "season";
    const bounds = canvas.map.getBounds();
    const box = [Math.floor(bounds.getWest()), Math.floor(bounds.getSouth()), Math.ceil(bounds.getEast()), Math.ceil(bounds.getNorth())].join(",");
    const wanted = [near && box, time.key, choices()].join();
    if (wanted === pointView) return;
    pointView = wanted;
    let points: HotspotFeature[] = [];
    try {
      if (near) points = await (time.key === "24h" ? areas.version.dayPoints("points") : areas.version.weekPoints(box));
    } catch { pointView = ""; }
    if (wanted !== pointView) return;
    canvas.setPoints(points.filter(point => pointPasses(point.properties.hotspot_id)),
      id => groupOf.get(id), age);
  }

  let cellView = "";
  async function drawCells() {
    if (!canvas) return;
    const resolution = canvas.map.getZoom() < 6.5 ? 5 : 6;
    const wanted = land === "other" && time.key !== "season" ? `${resolution} ${time.key}` : "";
    if (wanted === cellView) return;
    cellView = wanted;
    const totals = new Map<string, number>();
    try {
      const rows: CellRow[] = wanted ? await areas.version.cells(resolution) : [];
      if (wanted !== cellView) return;
      for (const [id, cover, , seen, number] of rows) {
        if (cover === "in_tree_cover" || time.key === "24h" && seen !== "lt_6h" && seen !== "6h_24h") continue;
        totals.set(id, (totals.get(id) ?? 0) + number);
      }
    } catch { cellView = ""; }
    canvas.setCells(totals);
  }

  function fitPlace(instant = false) {
    ownMove = true;
    canvas?.fit(place?.map_bounds ?? india, instant);
  }

  async function choosePlace(next: Place | undefined, fromList = false) {
    place = next;
    group = undefined;
    everything = false;
    if (land === "other" && time.key === "season") land = "tree";
    render(true);
    fitPlace();
    part("panel").scrollTop = 0;
    if (fromList) part("name").focus({ preventScroll: !phone.matches });
  }

  function chooseGroup(next: FireGroup, fromList = false) {
    group = next;
    if (time.key === "24h" && !next.day) { time = times[1]; showTime(time.key); }
    render(true);
    part("panel").scrollTop = 0;
    if (!canvas) return;
    const lon = time.key === "24h" ? next.day?.lon ?? next.lon : next.lon;
    const lat = time.key === "24h" ? next.day?.lat ?? next.lat : next.lat;
    if (fromList) {
      ownMove = true;
      canvas.fit(groupBounds(next));
      part("group-title").focus({ preventScroll: !phone.matches });
    } else if (!canvas.map.getBounds().contains([lon, lat])) canvas.map.panTo([lon, lat]);
  }

  async function chooseAt(stateCode: string, districtCode: string | null) {
    const current = place && stateOf(place)?.lgd_code;
    const state = areas.index.states.find(item => item.lgd_code === stateCode);
    if (!state) return;
    // The first tap opens the state. The next one opens a district in it.
    if (districtCode && (current === stateCode || canvas!.map.getZoom() >= 7.4)) {
      const district = (await areas.districts(state)).find(item => item.lgd_code === districtCode);
      if (district) {
        if (district.lgd_code !== place?.lgd_code || group) await choosePlace({ ...district, state_lgd_code: stateCode });
        return;
      }
    }
    if (current !== stateCode || group) await choosePlace(state);
  }

  const card = part("hover");
  function hover(what: string | null, x: number, y: number) {
    card.hidden = true;
    if (!what) return;
    const [kind, code] = what.split(" ");
    let title = "", note = "";
    if (kind === "alert") {
      title = "Official pre-fire alert";
      note = `${agency(alerts[Number(code)])}, until ${timeLabel(alerts[Number(code)].expires)}`;
    } else if (kind === "group") {
      const item = groupOf.get(code);
      if (!item) return;
      title = item.steady ? "Steady heat" : `${formatCount(hotspots(item))} hotspot${hotspots(item) === 1 ? "" : "s"}`;
      note = `${item.district ? displayPlace(item.district) + ", " : ""}last seen ${ago(item.last)}`;
    } else {
      const name = (kind === "state" ? labels?.states : labels?.districts)?.find(([id]) => String(id) === code)?.[1];
      if (!name) return;
      title = displayPlace(name);
      if (filtering()) {
        const number = matching().filter(item => !item.steady && item[kind === "state" ? "state_lgd_code" : "district_lgd_code"] === code).length;
        note = `${formatCount(number)} possible fire${number === 1 ? " matches" : "s match"}`;
      } else if (kind === "state" && land === "tree") {
        const row = states.rows.find(([item]) => item.lgd_code === code);
        const number = row?.[states.periods.indexOf(time.period) + 1];
        if (typeof number === "number") note = `${formatCount(number)} hotspot${number === 1 ? "" : "s"} in forest or tree cover`;
      }
    }
    card.replaceChildren(element("b", title), ...(note ? [element("span", note)] : []));
    card.hidden = false;
    placeCard(card, stage, x, y);
  }

  function failed(show: boolean) {
    part("failed").hidden = !show;
    if (show) part("start").hidden = placeView.hidden = groupView.hidden = alertView.hidden = true;
  }

  /** Read the address. Older links used the same words for the time, the place and the view. */
  async function readAddress() {
    const query = new URLSearchParams(location.search);
    const wanted = query.get("window") ?? "24h";
    time = times.find(item => item.key === wanted) ?? (wanted === "168" ? times[1] : times[0]);
    land = query.get("land") === "other" && time.key !== "season" ? "other" : "tree";
    showTime(time.key);
    tour = /^(top|[1-9]\d{0,9}(,[1-9]\d{0,9}){0,19})$/.exec(query.get("tour") ?? "")?.[0] ?? "";
    showTour();
    filters = readFilters(query);
    panel.show(filters);
    const hidden = query.get("hide")?.split(",") ?? [];
    for (const name of layerNames) layer(name).checked = !hidden.includes(name);
    layer(land === "other" ? "land][value=other" : "land][value=tree").checked = true;
    readBackground();
    const code = new URLSearchParams(location.hash.slice(1)).get("place");
    const id = query.get("hotspot");
    group = id ? groupOf.get(id) : undefined;
    // A link to an older hotspot can point outside the last 24 hours.
    if (group && time.key === "24h" && !group.day) { time = times[1]; showTime(time.key); }
    place = code && /^[1-9]\d{0,9}$/.test(code) ? await placeByCode(areas, code) : undefined;
    tv.set(query.get("tv") === "1");
    return group ? undefined : alerts.find(item => item.id === query.get("alert") && inForce(item));
  }

  function startingView() {
    const values = (new URLSearchParams(location.search).get("view") ?? "").split(",").map(Number);
    return values.length === 3 && values.every(Number.isFinite) && Math.abs(values[1]) < 85 && !group && !place
      ? { lng: values[0], lat: values[1], zoom: Math.min(closest() ?? 13, Math.max(2.5, values[2])) } : undefined;
  }

  async function startCanvas(view: ReturnType<typeof startingView>, box: ReturnType<typeof boundsFromHash>) {
    const files = await areas.version.indiaMap();
    const names = fetch(files.labels).then(response => {
      if (!response.ok) throw new Error("Names unavailable");
      return response.json() as Promise<Labels>;
    });
    const [{ makeMap }] = await Promise.all([import("./canvas"), nameFontReady()]);
    const made = await makeMap(part("canvas"), files, {
      bounds: group ? groupBounds(group) : place?.map_bounds ?? (box ? [...box[0], ...box[1]] as Bounds : india),
      view,
      closest: closest(),
      mark: id => { const found = groupOf.get(id); if (found) chooseGroup(found); },
      alert: order => void chooseAlert(alerts[order]),
      place: (state, district) => void chooseAt(state, district).catch(() => failed(true)),
      moved: byHand => {
        if (byHand) ownMove = false;
        void drawPoints();
        void drawCells();
        showCloser();
        if (!ownMove) address(false);
        ownMove = false;
      },
      hover,
      trouble: () => { part("trouble").hidden = false; },
    });
    canvas = made;
    enlarge();
    stage.dataset.ready = "";
    part("tools").hidden = false;
    canvas.map.on("movestart", () => { card.hidden = true; });
    drawMarks();
    canvas.setFocus(place ? `${isDistrict(place) ? "district" : "state"}-${place.lgd_code}` : "");
    canvas.choose(group?.id ?? "");
    canvas.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
    showCloser();
    names.then(list => {
      labels = list;
      // Larger states keep their names when there is no room for all of them.
      const width = new Map(areas.index.states.map(({ lgd_code, map_bounds: [w, s, e, n] = [0, 0, 0, 0] }) => [lgd_code, (e - w) * (n - s)]));
      list.states.sort((a, b) => (width.get(String(b[0])) ?? 0) - (width.get(String(a[0])) ?? 0));
      made.setLabels(list);
    }).catch(() => { part("trouble").hidden = false; });
    onTheme(() => made.setTheme());
    if (satelliteEnabled) {
      const control = part("satellite");
      const [{ bindSatellite, readBackground: pictureFor }, { addProtocol }] = await Promise.all([import("../../lib/fire-map/satellite-map"), import("maplibre-gl")]);
      const picture = bindSatellite(made.map, control, { below: "cells", protocol: sharpEnabled ? addProtocol : undefined, changed: shown => {
        made.setSatellite(Boolean(shown));
        pictureShown = Boolean(shown);
        drawMarks();
        // The picture from NASA lies below the sharp one and shows until each part has come.
        part("credit").textContent = shown?.product === "Esri" ? `Boundaries: Survey of India · ${detailedPictureSource}`
          : (shown ? root.dataset.satelliteCredit! : root.dataset.credit!) + (shown?.product === "S2" ? ` · ${sharpPictureSource(shown.date)}` : "");
      } });
      const showBackground = () => {
        made.setClosest(closest());
        picture.set(pictureFor(background));
      };
      showBackground();
      control.addEventListener("change", event => {
        const { value } = event.target as HTMLInputElement;
        background = value === "map" ? "" : value;
        address(false);
        showBackground();
      });
      addEventListener("popstate", showBackground);
    }
  }

  async function readCounts(from: Areas) {
    const counts = await from.version.stateDirectory<StateCounts>();
    if (!counts || counts.schema_version !== 1) throw new Error("Invalid state directory");
    return counts;
  }
  function use(next: Areas, counts: StateCounts, found: FireGroup[], official: OfficialAlert[]) {
    alerts = official;
    alertsDrawn = "";
    areas = next;
    states = counts;
    groups = found;
    groupOf = new Map(found.flatMap(item => item.members.map(id => [id, item])));
    cutoff = Date.parse(next.version.snapshot.map_as_of);
    pointView = cellView = "";
    loadedAt = Date.now();
    panel.fill(groups);
  }
  const showAge = () => { for (const line of root.querySelectorAll<HTMLElement>("[data-cutoff]")) showCutoff(line, areas.index.as_of); };

  /** Swap in newer data and keep the view. Nothing changes until all of it has loaded. */
  async function refresh() {
    if (!areas) return load();
    const publisher = openPublication(endpoint, location.href);
    const latest = await publisher.latest(true);
    if (latest.version !== areas.version.snapshot.version) {
      const next = await openAreas(publisher.version(latest));
      const [counts, found, official] = await Promise.all([readCounts(next), next.version.fireGroups("groups"), next.version.officialAlerts("alerts")]);
      const chosen = group, open = alert?.id;
      use(next, counts, found, official);
      panel.show(filters);
      group = chosen && (groupOf.get(chosen.id) ?? found.find(item => item.members.some(id => chosen.members.includes(id))));
      part("trouble").hidden = true;
      render(false, alerts.find(item => item.id === open));
    } else if (group) showGroup();
    loadedAt = Date.now();
    showAge();
  }

  async function load() {
    failed(false);
    part("loading").hidden = false;
    try {
      const next = await pageAreas(endpoint);
      const missing = () => { part("trouble").hidden = false; return []; };
      const [counts, found, official] = await Promise.all([readCounts(next),
        next.version.fireGroups("groups").catch(missing), next.version.officialAlerts("alerts").catch(missing), preparePlaceLinks()]);
      use(next, counts, found, official);
      showAge();
      const open = await readAddress();
      // The address changes on the first render, so read where to start before it.
      const view = startingView(), box = boundsFromHash(location.hash);
      part("start").hidden = true;
      render(false, open);
      if (!canvas) {
        await startCanvas(view, box).catch(() => {
          part("no-map").hidden = false;
        });
        if (open && alert === open) void fitAlert(open);
      }
    } catch {
      failed(true);
    } finally {
      part("loading").hidden = true;
    }
  }

  const showTime = choice(part("times"), key => {
    time = times.find(item => item.key === key)!;
    if (time.key === "season" && land === "other") { land = "tree"; layer("land][value=tree").checked = true; }
    render(true);
  });
  function setLand(next: "tree" | "other") {
    land = next;
    layer(`land][value=${next}`).checked = true;
    if (land === "other" && time.key === "season") { time = times[1]; showTime(time.key); }
    group = undefined;
    render(true);
  }
  part("swap").addEventListener("click", () => setLand(land === "tree" ? "other" : "tree"));
  part("more").addEventListener("click", () => {
    everything = true;
    showPlace().then(() => part("rows").querySelector("button")?.focus({ preventScroll: true }), () => failed(true));
  });
  part("back").addEventListener("click", () => void choosePlace(place && isDistrict(place) ? stateOf(place) : undefined, true));
  part("group-back").addEventListener("click", () => {
    group = undefined;
    render(true);
    if (canvas && canvas.map.getZoom() >= closeZoom) fitPlace();
    part("name").focus({ preventScroll: true });
  });
  part("alert-back").addEventListener("click", () => {
    render(true);
    fitPlace();
    part("name").focus({ preventScroll: true });
  });
  part("closer").addEventListener("click", () => {
    ownMove = true;
    canvas?.fit(groupBounds(group!));
  });
  const nearButton = part<HTMLButtonElement>("near-button"), nearProblem = part("near-problem");
  nearButton.addEventListener("click", async () => {
    nearButton.disabled = true;
    nearProblem.hidden = true;
    try {
      const found = await locate();
      const at = await canvas!.placeAt(...found.spot);
      if (!at) throw new Error("You seem to be outside India. This map covers India only.");
      const state = areas.index.states.find(item => item.lgd_code === at.state);
      if (!state) throw new Error("We could not find your state.");
      const district = at.district && (await areas.districts(state)).find(item => item.lgd_code === at.district);
      here = found;
      const next = district ? { ...district, state_lgd_code: at.state } : state;
      herePlace = next.lgd_code;
      canvas!.setHere(found.spot);
      await choosePlace(next, true);
    } catch (error) {
      nearProblem.textContent = error instanceof Error ? error.message : String(error);
      nearProblem.hidden = false;
    } finally {
      nearButton.disabled = false;
    }
  });
  part("retry").addEventListener("click", () => void load());
  function setFilters(next: Filters) {
    filters = next;
    if (filterWords(next).length && !filtering()) {
      land = "tree";
      layer("land][value=tree").checked = true;
      if (time.key === "season") { time = times[1]; showTime(time.key); }
    }
    group = undefined;
    everything = false;
    panel.show(next);
    render(true);
  }
  const noFilters = () => readFilters(new URLSearchParams());
  part("clear").addEventListener("click", () => { setFilters(noFilters()); part("name").focus({ preventScroll: true }); });
  part("clear-all").addEventListener("click", () => {
    filters = noFilters();
    panel.show(filters);
    void choosePlace(undefined);
  });
  /** Rem sizes grow on a TV, and the names and marks on the map grow with them. */
  function enlarge() { canvas?.setScale(tv.on() ? parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 : 1); }
  const tourChoice = part<HTMLSelectElement>("tv-tour");
  function topStates() {
    const column = states.periods.indexOf(time.period) + 1;
    const found = Map.groupBy(matching().filter(item => !item.steady), item => item.state_lgd_code);
    return states.rows.map(([item, ...values]) => ({ item, count: filtering() ? found.get(item.lgd_code)?.length ?? 0 : values[column - 1] }))
      .filter(({ count }) => count > 0).sort((a, b) => b.count - a.count).slice(0, 5).map(({ item }) => item);
  }
  async function moveOn() {
    if (!areas) return;
    const chosen = tour === "top" ? topStates() : await collect(tour.split(","), code => placeByCode(areas, code));
    const stops = [undefined, ...chosen.filter(item => item !== undefined)];
    // A place that is not in the list leads back to India.
    place = stops[(stops.findIndex(item => item?.lgd_code === place?.lgd_code) + 1) % stops.length];
    group = undefined;
    everything = false;
    render();
    fitPlace();
  }
  const tv = tvView(part("tv"), {
    refresh, move: moveOn, touring: () => Boolean(tour),
    changed: () => {
      enlarge();
      if (!areas) return;
      address(false);
      if (!group) fitPlace(true);
    },
  });
  /** My places go into the address as codes, so a link carries them to the TV. */
  function showTour() {
    const mine = myPlaces().join(",");
    const option = tourChoice.querySelector<HTMLOptionElement>("[data-mine-tour]")!;
    option.value = tour && tour !== "top" ? tour : mine;
    option.textContent = tour && tour !== "top" && tour !== mine ? "Move between the places in this link" : "Move between My places";
    option.disabled = !option.value;
    tourChoice.value = tour;
  }
  tourChoice.addEventListener("change", () => {
    tour = tourChoice.value;
    address(false);
    tv.wait();
  });
  part("tv-open").addEventListener("click", () => { showTour(); tv.set(true); tv.fill(); part("tv-exit").focus({ preventScroll: true }); });
  part("tv-exit").addEventListener("click", () => { tv.set(false); part("tv-open").focus({ preventScroll: true }); });
  document.addEventListener("visibilitychange", () => {
    // A tab left open shows newer data when the person comes back to it.
    if (!document.hidden && !tv.on() && areas && Date.now() - loadedAt > 15 * 60_000) void refresh().catch(() => {});
  });
  const layers = part("layers");
  const closeLayers = popup(layers, part("layers-button"));
  const closeFilters = popup(part("filters"), part("filters-button"));
  part("filters-done").addEventListener("click", () => closeFilters(true));
  part("layers-button").addEventListener("click", () => closeFilters());
  part("filters-button").addEventListener("click", () => closeLayers());
  layers.addEventListener("change", event => {
    const input = event.target as HTMLInputElement;
    if (input.name === "land") setLand(input.value as "tree" | "other");
    else {
      canvas?.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
      if (group || alert && layer("alerts").checked) drawMarks(); else render();
      address(false);
      remember();
    }
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-zoom]")) button.addEventListener("click", () => {
    if (button.dataset.zoom === "india") {
      if (place || group || alert) void choosePlace(undefined);
      else fitPlace();
    } else canvas?.zoom(button.dataset.zoom === "in" ? 1 : -1);
  });
  const follow = async () => {
    if (!areas) return;
    const open = await readAddress();
    canvas?.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
    render(false, open);
    if (group) canvas?.fit(groupBounds(group));
    else if (open) await fitAlert(open);
    else fitPlace();
  };
  addEventListener("popstate", () => void follow().catch(() => failed(true)));
  void load();
}
