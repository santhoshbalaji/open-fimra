import { dossierEnabled, satelliteEnabled } from "../../lib/fire-map/config";
import type { CellRow, FireGroup, HotspotFeature } from "../../lib/fire-map/publication";
import { boundsFromHash } from "../../lib/fire-map/map-links";
import { formatCount } from "../../lib/numbers";
import { firePageHref } from "../../lib/pages";
import { collect, displayPlace, pageAreas, placeHref, preparePlaceLinks, type Areas, type Period, type Place, type Summary }
  from "../../lib/portal/areas";
import { dailySeries } from "../../lib/portal/charts";
import { element } from "../../lib/portal/dom";
import { placeByCode } from "../../lib/portal/find-place";
import { timeLabel } from "../../lib/timestamps";
import { ago, showCutoff } from "../cutoff";
import { choice, drawBig, drawDays } from "../draw";
import { compareSeasons } from "../numbers";
import { times, type Time } from "../times";
import type { FireMapCanvas } from "./canvas";
import { nameFontReady, onTheme } from "./colours";
import { saveButton, myPlaces, readMine } from "../my-places";
import { locate, nearestFire, wayTo, type Here } from "./near";
import { weekPlayer } from "./week";
import { ageAt, closeZoom, india, keyItem, noSeasonMarks, roomAround, type Bounds, type Labels, type Mark } from "./view";

interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }
type Row = { label: string; note?: string; count?: number; choose: () => void };
const shortList = 5;

export function fireMap(root: HTMLElement, endpoint: string) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const stage = part("stage");
  const placeView = part("place-view"), groupView = part("group-view");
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
  let everything = false;
  let satelliteOn = new URLSearchParams(location.search).get("background") === "satellite";
  let pictureShown = false;
  let turn = 0;
  let ownMove = false;
  let here: Here | undefined;
  let herePlace = "";
  let playing = false;

  const age = (date: string) => ageAt(cutoff, date);
  const isDistrict = (item: Place) => Boolean(item.state_lgd_code);
  const stateOf = (item: Place) => isDistrict(item) ? areas.index.states.find(state => state.lgd_code === item.state_lgd_code) : item;
  const sameArea = (item: FireGroup, area: Place) => (isDistrict(area) ? item.district_lgd_code : item.state_lgd_code) === area.lgd_code;
  /** The season has no marks. Its lists still show where heat was seen this week. */
  const shownGroups = () => time.key === "24h" ? groups.filter(item => item.day) : groups;
  const hotspots = (item: FireGroup) => time.key === "24h" ? item.day?.hotspots ?? 0 : item.hotspots;

  function address(push: boolean) {
    const url = new URL(location.href);
    const query = url.searchParams;
    const set = (key: string, value: string | false | undefined) => { if (value) query.set(key, value); else query.delete(key); };
    set("window", time.key !== "24h" && time.key);
    set("land", land === "other" && "other");
    set("background", satelliteOn && "satellite");
    set("hotspot", group?.id);
    const center = canvas?.map.getCenter();
    set("view", !place && !group && center && canvas!.map.getZoom() > 6 &&
      [center.lng.toFixed(4), center.lat.toFixed(4), canvas!.map.getZoom().toFixed(2)].join(","));
    for (const old of ["hexagons", "age", "source", "confidence", "layers", "recurrence", "outlook", "metric"]) query.delete(old);
    url.hash = place ? `place=${place.lgd_code}` : "";
    if (url.href.replace(/#$/, "") !== location.href.replace(/#$/, "")) history[push ? "pushState" : "replaceState"](null, "", url);
  }

  function fillRows(list: HTMLElement, rows: readonly Row[]) {
    const largest = Math.max(1, ...rows.map(row => row.count ?? 0));
    list.replaceChildren(...rows.map(row => {
      const button = element("button");
      button.type = "button";
      button.append(element("span", row.label));
      if (row.note) button.append(element("small", row.note));
      if (row.count !== undefined) {
        button.append(element("b", formatCount(row.count)));
        const bar = element("i");
        bar.style.inlineSize = `${100 * row.count / largest}%`;
        button.append(bar);
      }
      button.addEventListener("click", row.choose);
      const item = element("li");
      item.append(button);
      return item;
    }));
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
    if (!place) {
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
      if (land === "tree") rows = shownGroups().filter(item => sameArea(item, area)).map(groupRow);
      total = rows.length;
      words = `See all ${total}`;
    }
    if (current !== turn) return;
    const shown = everything ? rows : rows.filter(row => row.count !== 0).slice(0, shortList);
    fillRows(list, shown);
    more.textContent = words;
    more.hidden = everything || total <= shown.length || place !== undefined && !isDistrict(place) && total < 2;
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
    groupView.hidden = true;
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
    part("unit").textContent = `${number === 1 ? "hotspot" : "hotspots"} ${land === "tree" ? "in tree cover" : "on other land"}`;
    part("status").textContent = `${name}: ${formatCount(number)} ${part("unit").textContent}, ${time.words}`;
    part("swap").textContent = land === "tree" ? `${formatCount(all - tree)} more on other land` : `${formatCount(tree)} more in tree cover`;
    const days = part("days-section");
    days.hidden = land === "other";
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
    const comparison = part("comparison");
    comparison.hidden = true;
    await showList(current, summary);
    if (land === "other" || current !== turn) return;
    try {
      const national = await areas.season(String(areas.index.current_season));
      const bins = place ? await areas.areaSeason(place, national) : national;
      if (current === turn) showComparison(national, bins);
    } catch { /* The counts are complete without the comparison. */ }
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
    fillRows(part("near-rows"), nearest ? [{ label: "Nearest possible fire in tree cover",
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
    placeView.hidden = true;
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

  const groupBounds = (item: FireGroup) => roomAround(item.outline?.flat(2) ?? [[item.lon, item.lat]]);
  const showCloser = () => { part("closer").hidden = !canvas || canvas.map.getZoom() >= closeZoom; };

  function render(push = false) {
    drawMarks();
    canvas?.setFocus(place ? `${isDistrict(place) ? "district" : "state"}-${place.lgd_code}` : "");
    canvas?.choose(group?.id ?? "");
    if (group) showGroup();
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
      return points.filter(point => inPlace(point) && (steadyShown() || !isSteady(point.properties.hotspot_id)));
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
    week.offer(canvas && time.key === "7d" && land === "tree" && !group ? `${place?.lgd_code ?? "india"} ${steadyShown()}` : "");
    const key = part("legend");
    if (playing) key.replaceChildren(keyItem("day", "This day"), keyItem("before", "The day before"),
      ...(steadyShown() ? [keyItem("steady", "Steady heat")] : []));
    else if (time.key === "season") key.replaceChildren(element("span", noSeasonMarks));
    else if (land === "other") key.replaceChildren(keyItem("few", "Few"), keyItem("many", "Many hotspots on other land"));
    else key.replaceChildren(keyItem("day", "Last 24 hours"), ...(time.key === "7d" ? [keyItem("days", "1–3 days"), keyItem("week", "3–7 days")] : []),
      ...(steadyShown() ? [keyItem("steady", "Steady heat")] : []));
    if (layer("trees").checked && !pictureShown) key.append(keyItem("trees", "Tree cover"));
    if (here) key.append(keyItem("here", "You"));
    if (!canvas) return;
    const day = time.key === "24h";
    const marks: Mark[] = time.key === "season" || land === "other" ? [] : shownGroups().filter(item => steadyShown() || !item.steady)
      .map(item => ({ group: item, count: hotspots(item), age: age(item.last) }));
    canvas.setMarks(marks, day);
    void drawPoints();
    void drawCells();
  }

  const layer = (name: string) => root.querySelector<HTMLInputElement>(`[name=${name}]`)!;
  const steadyShown = () => layer("steady").checked;

  let pointView = "";
  async function drawPoints() {
    if (!canvas) return;
    const near = canvas.map.getZoom() >= closeZoom - .4 && land === "tree" && time.key !== "season";
    const bounds = canvas.map.getBounds();
    const box = [Math.floor(bounds.getWest()), Math.floor(bounds.getSouth()), Math.ceil(bounds.getEast()), Math.ceil(bounds.getNorth())].join(",");
    const wanted = [near && box, time.key, steadyShown()].join();
    if (wanted === pointView) return;
    pointView = wanted;
    let points: HotspotFeature[] = [];
    try {
      if (near) points = await (time.key === "24h" ? areas.version.dayPoints("points") : areas.version.weekPoints(box));
    } catch { pointView = ""; }
    if (wanted !== pointView) return;
    canvas.setPoints(steadyShown() ? points : points.filter(point => !groupOf.get(point.properties.hotspot_id)?.steady),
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
    if (kind === "group") {
      const item = groupOf.get(code);
      if (!item) return;
      title = item.steady ? "Steady heat" : `${formatCount(hotspots(item))} hotspot${hotspots(item) === 1 ? "" : "s"}`;
      note = `${item.district ? displayPlace(item.district) + ", " : ""}last seen ${ago(item.last)}`;
    } else {
      const name = (kind === "state" ? labels?.states : labels?.districts)?.find(([id]) => String(id) === code)?.[1];
      if (!name) return;
      title = displayPlace(name);
      if (kind === "state" && land === "tree") {
        const row = states.rows.find(([item]) => item.lgd_code === code);
        const number = row?.[states.periods.indexOf(time.period) + 1];
        if (typeof number === "number") note = `${formatCount(number)} hotspot${number === 1 ? "" : "s"} in tree cover`;
      }
    }
    card.replaceChildren(element("b", title), ...(note ? [element("span", note)] : []));
    card.hidden = false;
    const width = card.offsetWidth, room = stage.clientWidth;
    card.style.translate = `${Math.min(x + 14, room - width - 8)}px ${Math.max(8, y - card.offsetHeight - 10)}px`;
  }

  function failed(show: boolean) {
    part("failed").hidden = !show;
    if (show) part("start").hidden = placeView.hidden = groupView.hidden = true;
  }

  /** Read the address. Older links used the same words for the time, the place and the view. */
  async function readAddress() {
    const query = new URLSearchParams(location.search);
    const wanted = query.get("window") ?? "24h";
    time = times.find(item => item.key === wanted) ?? (wanted === "168" ? times[1] : times[0]);
    land = query.get("land") === "other" && time.key !== "season" ? "other" : "tree";
    showTime(time.key);
    layer(land === "other" ? "land][value=other" : "land][value=tree").checked = true;
    satelliteOn = query.get("background") === "satellite";
    const code = new URLSearchParams(location.hash.slice(1)).get("place");
    const id = query.get("hotspot");
    group = id ? groupOf.get(id) : undefined;
    // A link to an older hotspot can point outside the last 24 hours.
    if (group && time.key === "24h" && !group.day) { time = times[1]; showTime(time.key); }
    place = code && /^[1-9]\d{0,9}$/.test(code) ? await placeByCode(areas, code) : undefined;
  }

  function startingView() {
    const values = (new URLSearchParams(location.search).get("view") ?? "").split(",").map(Number);
    return values.length === 3 && values.every(Number.isFinite) && Math.abs(values[1]) < 85 && !group && !place
      ? { lng: values[0], lat: values[1], zoom: Math.min(13, Math.max(2.5, values[2])) } : undefined;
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
      mark: id => { const found = groupOf.get(id); if (found) chooseGroup(found); },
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
      const { bindSatellite } = await import("../../lib/fire-map/satellite-map");
      const picture = bindSatellite(made.map, control, "cells", shown => {
        made.setSatellite(shown);
        pictureShown = shown;
        drawMarks();
        part("credit").textContent = shown ? root.dataset.satelliteCredit! : root.dataset.credit!;
      });
      picture.set(satelliteOn);
      control.addEventListener("change", event => {
        satelliteOn = (event.target as HTMLInputElement).value === "satellite";
        address(false);
        picture.set(satelliteOn);
      });
      addEventListener("popstate", () => picture.set(satelliteOn));
    }
  }

  async function load() {
    failed(false);
    part("loading").hidden = false;
    try {
      areas = await pageAreas(endpoint);
      const [counts, found] = await Promise.all([areas.version.stateDirectory<StateCounts>(),
        areas.version.fireGroups("groups").catch(() => { part("trouble").hidden = false; return []; }), preparePlaceLinks()]);
      if (!counts || counts.schema_version !== 1) throw new Error("Invalid state directory");
      states = counts;
      groups = found;
      groupOf = new Map(found.flatMap(item => item.members.map(id => [id, item])));
      cutoff = Date.parse(areas.version.snapshot.map_as_of);
      for (const line of root.querySelectorAll<HTMLElement>("[data-cutoff]")) showCutoff(line, areas.index.as_of);
      await readAddress();
      // The address changes on the first render, so read where to start before it.
      const view = startingView(), box = boundsFromHash(location.hash);
      part("start").hidden = true;
      render();
      if (!canvas) {
        await startCanvas(view, box).catch(() => {
          part("no-map").hidden = false;
        });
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
  const layers = part("layers"), opener = part("layers-button");
  function openLayers(open: boolean) {
    layers.hidden = !open;
    opener.setAttribute("aria-expanded", String(open));
  }
  opener.addEventListener("click", () => openLayers(layers.hidden));
  root.addEventListener("keydown", event => {
    if (event.key === "Escape" && !layers.hidden) { openLayers(false); opener.focus(); }
  });
  document.addEventListener("pointerdown", event => {
    const target = event.target as Node;
    if (!layers.hidden && !layers.contains(target) && !opener.contains(target)) openLayers(false);
  });
  layers.addEventListener("change", event => {
    const input = event.target as HTMLInputElement;
    if (input.name === "land") setLand(input.value as "tree" | "other");
    else if (input.name === "steady") drawMarks();
    else {
      canvas?.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
      drawMarks();
    }
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-zoom]")) button.addEventListener("click", () => {
    if (button.dataset.zoom === "india") {
      if (place || group) void choosePlace(undefined);
      else fitPlace();
    } else canvas?.zoom(button.dataset.zoom === "in" ? 1 : -1);
  });
  const follow = async () => {
    if (!areas) return;
    await readAddress();
    render();
    if (group) canvas?.fit(groupBounds(group));
    else fitPlace();
  };
  addEventListener("popstate", () => void follow().catch(() => failed(true)));
  void load();
}
