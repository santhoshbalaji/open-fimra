import { archiveSeasonYear, seasonMonths, type ArchiveSeason } from "../../lib/fire-map/archive-seasons";
import type { GeoJSON } from "geojson";
import type { Park, ParkCatalogue } from "../../lib/fire-map/parks";
import { detailedPictureSource, sharpPictureSource } from "../../lib/credits";
import { detailedEnabled, detailedKey, dossierEnabled, satelliteEnabled, sharpEnabled } from "../../lib/fire-map/config";
import { detailedZoom } from "../../../../../packages/satellite-pictures/detailed";
import { isMonth, openMonths, type MonthNumbers, type Months } from "../../lib/fire-map/months";
import { keepPublication } from "../../lib/fire-map/last-publication";
import { patientFetch, pause } from "../../lib/fire-map/patience";
import type { FireGroup, HotspotFeature, OfficialAlert } from "../../lib/fire-map/publication";
import { boundsFromHash } from "../../lib/fire-map/map-links";
import { formatCount } from "../../lib/numbers";
import { firePageHref, pageHref } from "../../lib/pages";
import { collect, displayPlace, openAreas, openPage, placeHref, preparePlaceLinks, type Areas, type Place }
  from "../../lib/portal/areas";
import { element, link, setLink } from "../../lib/portal/dom";
import { isPlaceKey, isPlaceList, placeByCode, placeKey } from "../../lib/portal/place-key";
import { istDate, timeLabel } from "../../lib/timestamps";
import { countAction } from "../../lib/visit";
import { ago, lookingWords } from "../cutoff";
import { ask } from "../again";
import { choice, drawBig, fillRows, pages, type Row } from "../draw";
import { monthChoice, monthWords } from "../month";
import { positionText } from "../position";
import { bindPosition } from "../share";
import { firesBehind, type Behind } from "./behind";
import { details, lastSeen, observations, possibleFires, season, weather } from "./panel";
import { rankings, total, type StateCounts } from "./rankings";
import { times, type Time } from "../times";
import type { ListedFire } from "../fire-list";
import type { FireMapCanvas, PlaybackPoint } from "./canvas";
import type { FireDrawing } from "./fire-layer";
import { copyLink } from "../copy";
import { sayWhenSlow } from "../../lib/slow";
import { css, nameFontReady, onTheme } from "./colours";
import { exactZoom, monthTile, readNear } from "./dots";
import type { Spot } from "./month-panel";
import { saveButton, myPlaces } from "../my-places";
import { openPublication, pointerUrl, type PublishedVersion } from "../../lib/fire-map/publication";
import { agency, coverage, inForce, quoteOf } from "../official";
import { tvView } from "./tv";
import { notSeen, seenIn, type Seen } from "./day";
import { filterPanel, filterWords, matches, needsDay, readFilters, recall, remember, type Filters } from "./filters";
import { locate, nearestFire, wayTo, type Here } from "./near";
import type { NearbyPoint } from "../../lib/fire-map/nearby-history";
import { ageAt, closeZoom, fineCellZoom, inArea, india, keyItem, placeCard, popup, roomAround, showSteady, type Bounds, type Labels, type Mark } from "./view";

export function fireMap(root: HTMLElement, endpoint: string) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const stage = part("stage");
  const filterButton = part("filters-button").querySelector("span")!;
  const panel = filterPanel(part("filters"), {
    areas: () => areas, change: setFilters, choose: next => void choosePlace(next),
  });
  const placeView = part("place-view"), groupView = part("group-view"), alertView = part("alert-view"), spotView = part("spot-view");
  const phone = matchMedia("(width < 960px)");
  let areas: Areas;
  let states: StateCounts | undefined;
  let groupsAvailable = false;
  let alertsAvailable = false;
  let names: Promise<Labels>;
  let groups: FireGroup[] = [];
  let groupOf = new Map<string, FireGroup>();
  let cutoff = 0;
  let canvas: FireMapCanvas | undefined;
  const fireTemplate = part<HTMLTemplateElement>("fire-template");
  type Camera = { lng: number; lat: number; zoom: number };
  type Seed = { title?: string; where?: string; point?: [number, number] };
  type OpenFire = { id: string; panel: HTMLElement; seed?: Seed; drawing?: FireDrawing; bounds?: Bounds;
    restored?: boolean; overviewChanged?: boolean; up?: { state: string; label: string } };
  let fire: OpenFire | undefined;
  let fireModule: Promise<typeof import("../fire")> | undefined;
  let fireTools: typeof import("../fire") | undefined;
  let fireLayer: ReturnType<typeof import("../fire")["fireLayer"]> | undefined;
  const fireSeeds = new Map<string, Seed>();
  const returns = new Map<number, { focus?: HTMLElement; view?: HTMLElement; top: number; sideTop: number; url: string }>();
  let returnId = 0;
  let labels: Labels | undefined;
  let time: Time = times[0];
  const largeHost = root.querySelector<HTMLElement>("[data-large-panel]");
  let large: ReturnType<typeof import("./large")["largePanel"]> | undefined;
  let largeModule: Promise<typeof import("./large")> | undefined;
  let largeYear: number | undefined;
  let find = "";
  let largeReady = false;
  let months: Months | null = null;
  /** A past month in place of a recent time, and its numbers for the chosen place. */
  let month: string | undefined;
  let monthNumbers: MonthNumbers | undefined;
  /** The month that the address asks for. It can have no files. */
  let askedMonth: string | undefined;
  /** The point of a past month that the reader pressed. */
  let spot: Spot | undefined;
  let land: "tree" | "other" = "tree";
  let place: Place | undefined;
  let nearby: { at: NearbyPoint; address: string; district: Place; state: Place } | undefined;
  let nearbyView: HTMLElement | undefined;
  let nearbyTools: typeof import("./nearby-panel") | undefined;
  let ring: ReturnType<typeof import("./nearby-panel")["nearbyRing"]> | undefined;
  let ringAt: NearbyPoint | undefined;
  let park: Park | undefined;
  let parkCatalogue: ParkCatalogue | undefined;
  let parkWindow: string | undefined;
  let parkAsked: string | undefined;
  let parkShape: GeoJSON | undefined;
  let parkOutline: ReturnType<FireMapCanvas["parkOutline"]> | undefined;
  let parkTools: typeof import("./park-panel") | undefined;
  let showPark: ReturnType<typeof import("./park-panel")["parkPanel"]> | undefined;
  let shapeOnMap: GeoJSON | undefined;
  let parkMonthsInView: string[] | undefined;
  let parkSeasons: ArchiveSeason[] = [];

  function drawParkOutline() {
    part("park-credit").hidden = !park || Boolean(fire);
    root.toggleAttribute("data-park-map-view", Boolean(park && !fire));
    part("filters-button").hidden = Boolean(park && !fire);
    const shape = park && !fire ? parkShape : undefined;
    if (shape === shapeOnMap || !canvas) return;
    shapeOnMap = shape;
    parkOutline?.remove();
    parkOutline = shape && canvas.parkOutline(park!, shape);
  }

  async function readPark(slug: string | undefined) {
    parkAsked = slug;
    const catalogue = slug && areas.version.snapshot.parks
      ? await import("../../lib/fire-map/parks").then(({ openParks, parkSlug }) => parkSlug(slug) ? openParks(areas.version) : null).catch(() => null)
      : null;
    if (parkAsked !== slug) return;
    const next = slug && catalogue?.find(slug) || undefined;
    parkCatalogue = next ? catalogue ?? undefined : undefined;
    if (park && !next) {
      parkWindow = parkMonthsInView = undefined;
      parkSeasons = [];
      monthPick.fill(months);
    }
    if (park !== next) parkShape = undefined;
    park = next;
  }

  /** A link that names a park starts its files together with the map's, not after them. */
  async function parkAhead(version: PublishedVersion, slug: string) {
    if (!version.snapshot.parks) return;
    void import("./park-panel").then(tools => { parkTools ??= tools; }).catch(() => { /* Asked again with the panel. */ });
    const catalogue = await import("../../lib/fire-map/parks").then(({ openParks }) => openParks(version));
    const named = catalogue?.find(slug);
    if (named) await catalogue!.read(named);
  }

  async function archiveForPark(wanted?: string) {
    if (!parkCatalogue) return;
    const { parkArchive } = await import("../../lib/fire-map/parks");
    const archive = parkArchive(parkCatalogue.index);
    parkSeasons = archive.seasons;
    monthPick.fill(archive.months, parkSeasons);
    parkWindow = isMonth(wanted) || archiveSeasonYear(wanted) ? wanted : undefined;
    setParkMonths();
  }

  function setParkMonths() {
    const index = parkCatalogue?.index;
    if (!index) { parkMonthsInView = undefined; return; }
    if (parkWindow && archiveSeasonYear(parkWindow)) {
      parkMonthsInView = parkSeasons.find(({ key }) => key === parkWindow)?.months ?? [];
    } else if (!parkWindow && time.key === "season") {
      parkMonthsInView = seasonMonths(index.current_season).filter(key => Object.hasOwn(index.month_coverage, key));
    } else {
      parkMonthsInView = undefined;
    }
  }

  function chooseParkWindow(next?: string) {
    [parkWindow, month, askedMonth, group, spot] = [next, isMonth(next) && months?.has(next) ? next : undefined, undefined, undefined, undefined];
    time = times[0];
    setParkMonths();
    render(true);
  }

  async function choosePark(slug: string) {
    leaveFire();
    clearNearby();
    const window = month ?? parkWindow;
    await readPark(slug);
    if (!park) return;
    [place, group, spot, land] = [undefined, undefined, undefined, "tree"];
    filters = noFilters();
    panel.show(filters);
    await archiveForPark(window);
    render(true);
    fitPlace();
    resetScroll();
    part("name").focus({ preventScroll: !phone.matches });
  }
  let group: FireGroup | undefined;
  let alerts: OfficialAlert[] = [];
  let alert: OfficialAlert | undefined;
  const sheets = details(part, item => void chooseAlert(item, true));
  const fillBehind = pages(part("behind"), 5);
  const lists = rankings(part, item => void choosePlace(item, true), item => {
    if (!group) canvas?.highlight(item);
  }, async () => states ??= await readCounts(areas).catch(() => undefined), slug => void choosePark(slug));
  let monthView: ReturnType<typeof import("./month-panel")["monthPanel"]> | undefined;
  let spots: ReturnType<typeof import("./month-panel")["spotPanel"]> | undefined;
  async function archivePanels() {
    const { monthPanel, spotPanel } = await import("./month-panel");
    monthView ??= monthPanel(part, item => void choosePlace(item, true));
    spots ??= spotPanel(part);
    return { monthView, spots };
  }
  const monthPick = monthChoice(placeView, next => {
    if (park) { chooseParkWindow(next); return; }
    [month, askedMonth, group, spot, land] = [next, undefined, undefined, undefined, "tree"];
    largeYear = undefined;
    if (!next && largeMode()) time = times[2];
    render(true);
  });
  recall();
  let filters: Filters = readFilters(new URLSearchParams(location.search));
  const largeMode = () => Boolean(largeHost && filters.large && !park);
  const groupFilters = () => largeMode() ? { ...filters, large: false } : filters;
  const extra = () => filterWords(groupFilters());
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
  /** The map is on its way to a place that the address already names. */
  let ownMove = false;
  let here: Here | undefined;
  let herePlace = "";
  let playing = false;
  /** What was seen of each group in the last 24 hours, for the filters that ask. */
  let daySeen: ReadonlyMap<string, Seen> | undefined;
  let dayFailed = false;
  /** Places the TV view moves between: "top", or place keys. */
  let tour = "";
  let loadedAt = 0;
  /** This is the last publication, and the newest one is still on its way. */
  let older = false;

  /** Parts of the map that did not load, and how to ask for each one again. */
  const failures = new Map<string, () => unknown>();
  function trouble(name: string, again: () => unknown) {
    failures.set(name, again);
    part("trouble").hidden = false;
  }
  function loaded(name: string) {
    failures.delete(name);
    part("trouble").hidden = !failures.size;
  }
  function noTrouble() {
    failures.clear();
    part("trouble").hidden = true;
  }
  part("trouble-retry").addEventListener("click", () => {
    const again = [...failures.values()];
    noTrouble();
    for (const ask of again) void ask();
  });

  const age = (date: string) => ageAt(cutoff, date);
  const layer = (name: string) => root.querySelector<HTMLInputElement>(`[name=${name}]`)!;
  const layerNames = ["steady", "trees", "districts", "alerts"];
  const steadyShown = () => layer("steady").checked;
  const isDistrict = (item: Place) => Boolean(item.state_lgd_code);
  const stateOf = (item: Place) => isDistrict(item) ? areas.index.states.find(state => state.lgd_code === item.state_lgd_code) : item;
  /** The season's local lists show where heat was seen this week. */
  const timedGroups = () => time.key === "24h" ? groups.filter(item => item.day) : groups;
  /** The filters choose between marks, so they need a time and a kind of land that has them. */
  const filtersApply = () => !park && !month && extra().length > 0 && land === "tree" && time.key !== "season";
  const asksDay = () => filtersApply() && time.key === "24h" && needsDay(filters);
  /** The marks wait for the last 24 hours, so they never show an answer about the week. */
  const waiting = () => groupsAvailable && asksDay() && !daySeen && !dayFailed;
  const filtering = () => filtersApply() && groupsAvailable && (!asksDay() || Boolean(daySeen));
  const passes = (item: FireGroup, day = time.key === "24h") => (steadyShown() || !item.steady)
    && (!filtering() || matches(filters, item, cutoff, day && daySeen ? daySeen.get(item.id) ?? notSeen : item));
  const matching = (area?: Place) => timedGroups().filter(item => passes(item) && (!area || inArea(item, area)));
  /** A hotspot newer than the groups has none. Only a filter leaves it out. */
  const pointPasses = (id: string) => { const item = groupOf.get(id); return item ? passes(item) : !filtering(); };
  const hotspots = (item: FireGroup) => time.key === "24h" ? item.day?.hotspots ?? 0 : item.hotspots;

  function address(push: boolean) {
    // Until the data is there, the address says where to go.
    if (!areas || !addressRead) return;
    const url = new URL(location.href);
    const query = url.searchParams;
    const set = (key: string, value: string | false | undefined) => { if (value) query.set(key, value); else query.delete(key); };
    set("park", park?.slug ?? parkAsked);
    set("at", !fire && nearby?.address);
    set("window", parkWindow ?? month ?? askedMonth ?? (time.key !== "24h" && time.key));
    set("land", land === "other" && "other");
    set("background", background);
    set("large", filters.large && "1");
    set("again", filters.again && "1");
    set("satellite", filters.satellite);
    set("heat", filters.heat > 0 && String(filters.heat));
    set("seen", filters.seen > 0 && String(filters.seen));
    set("hide", layerNames.filter(name => !layer(name).checked).join(","));
    set("hotspot", group?.id);
    set("fire", fire?.id);
    set("season", largeMode() && !month && time.key === "season" && largeYear !== undefined && String(largeYear));
    set("find", largeMode() && find);
    if (largeMode() && !fire) for (const old of ["state", "district"]) query.delete(old);
    set("alert", alert?.id);
    const center = canvas?.map.getCenter();
    // Until the map is there, the view in the address is still to come.
    if (!fire && (center || place || park || group || alert || nearby)) set("view", !ownMove && !place && !park && !group && !alert && !nearby && center && canvas!.map.getZoom() > 6 &&
      [center.lng.toFixed(4), center.lat.toFixed(4), canvas!.map.getZoom().toFixed(2)].join(","));
    set("tv", tv.on() && "1");
    set("tour", tv.on() && tour);
    for (const old of ["hexagons", "age", "source", "confidence", "layers", "recurrence", "outlook", "metric"]) query.delete(old);
    url.hash = place ? `place=${placeKey(place)}` : "";
    const href = url.href.replace(/([?&]at=-?[\d.]+)%2C/, "$1,");
    if (href.replace(/#$/, "") !== location.href.replace(/#$/, "")) history[push ? "pushState" : "replaceState"](push ? null : history.state, "", href);
    if (push && !tv.on()) remember();
  }

  /** Where the mark of a group lies at the chosen time. */
  const markOf = (item: FireGroup): [number, number] => time.key === "24h" ? [item.day?.lon ?? item.lon, item.day?.lat ?? item.lat] : [item.lon, item.lat];
  /** A link that opens this map with the mark chosen, without the filters of this reader. */
  const mapLink = (item: FireGroup) => new URL(`?${new URLSearchParams({ ...(time.key === "24h" ? {} : { window: "7d" }), hotspot: item.id })}`, location.origin + location.pathname).href;

  function groupRow(item: FireGroup): Row {
    const number = hotspots(item);
    return { label: item.steady ? "Steady heat" : `${formatCount(number)} hotspot${number === 1 ? "" : "s"}`,
      note: ago(item.last), choose: button => chooseGroup(item, button) };
  }

  /** Whole degrees, so close views read the same points. */
  const boxOf = ([west, south, east, north]: readonly number[]) => [Math.floor(west), Math.floor(south), Math.ceil(east), Math.ceil(north)].join(",");
  const weekBox = (area?: Place) => boxOf(area?.map_bounds ?? india);

  /** A group can cross a border. Only individual point codes locate a local observation. */
  async function localTimes(area: Place, number: number, current: () => boolean) {
    const filtered = filtering(), day = time.key === "24h";
    const content = part("observation-times");
    content.textContent = "Loading observation times…";
    part("all-times").hidden = true;
    try {
      if (!day && !area.map_bounds) throw new Error("No area for point lookup");
      const points = await (day ? areas.version.dayPoints("points") : areas.version.weekPoints(weekBox(area)));
      if (!current()) return;
      const found = points.filter(point => {
        if (!inPlace(point)) return false;
        if (!filtered) return true;
        const item = groupOf.get(point.properties.hotspot_id);
        return item && !item.steady && inArea(item, area) && passes(item);
      })
        .sort((a, b) => Date.parse(b.properties.observed_at) - Date.parse(a.properties.observed_at));
      if (!found.length) throw new Error("No observations");
      if (!filtered && found.length === number) lastSeen(part, time, found[0].properties.observed_at);
      if (isDistrict(area)) observations(part, found, filtered || found.length === number);
    } catch {
      if (current()) content.textContent = "Observation times are unavailable.";
    }
  }

  let doneWaiting = () => {};
  async function showPlace() {
    const id = ++turn;
    const current = () => id === turn;
    const area = place, selected = park, catalogue = parkCatalogue;
    part("parks-here").hidden = true;
    part("park-kind").hidden = part("park-panel").hidden = !selected;
    part("mode")?.toggleAttribute("hidden", Boolean(selected));
    placeView.hidden = false;
    groupView.hidden = alertView.hidden = spotView.hidden = true;
    const name = selected?.name ?? (area ? displayPlace(area.name) : "India");
    part("name").textContent = name;
    const words = month && monthWords(months!, month);
    document.title = words ? `${name} in ${words} on the fire map | Open FIMRA` : area || selected ? `${name} on the fire map | Open FIMRA` : root.dataset.title!;
    part("navigation").hidden = !area && !selected;
    const district = area && isDistrict(area);
    const parent = selected ? parkParent(selected) : district ? stateOf(area) : undefined;
    part("back").querySelector("span")!.textContent = parent ? displayPlace(parent.name) : "India";
    part("cutoff").textContent = (area ? "" : "Map · ") + timeLabel(areas.index.as_of).replace(", ", " · ");
    const page = part<HTMLAnchorElement>("page");
    page.hidden = largeMode() || Boolean(month);
    page.href = (area ? placeHref(area) : pageHref("places")) + (month ? "#" + month : time.key === "24h" ? "" : "#" + time.key);
    if (selected && catalogue) {
      part("summary").hidden = part("loading-count").hidden = part("near").hidden = part("filter-line").hidden = true;
      part("tv-line").textContent = "Hotspots inside and around the park";
      monthView?.hide();
      lists.clear();
      const window = parkWindow ?? time.key;
      try {
        parkTools ??= await import("./park-panel");
        if (!current()) return;
        showPark ??= parkTools.parkPanel(part, key => {
          if (key === "7d" || key === "season") part("times").querySelector<HTMLButtonElement>(`[value="${key}"]`)?.click();
          else chooseParkWindow(key);
          part("name").focus({ preventScroll: true });
        });
        await showPark(catalogue, selected, areas, window, current, geometry => {
          if (parkShape !== geometry) { parkShape = geometry; drawParkOutline(); }
        });
      } catch {
        if (current()) trouble("park", showPlace);
      }
      return;
    }
    saveButton(part<HTMLButtonElement>("save"), areas, area, part("save-status"));
    if (area && areas.version.snapshot.parks) {
      void import("../park-links").then(({ showParksHere }) =>
        showParksHere(part("parks-here"), areas, area, month ?? time.key, current, true)).catch(() => {});
    }
    if (largeHost) {
      const official = part("official-summary"), host = part(largeMode() ? "large-official" : "hotspot-official");
      if (official.parentElement !== host) host.append(official);
    }
    if (largeMode()) {
      monthView?.hide();
      part("summary").hidden = part("loading-count").hidden = true;
      part("tv-line").textContent = words ? `Archive · ${words}` : time.key === "season" ? "This season" : `The ${time.words}`;
      showFilters();
      showNear();
      if (!month) sheets.official(alertsAvailable ? alerts : undefined, area);
      void showLarge(current);
      return;
    }
    if (month) {
      part("summary").hidden = part("loading-count").hidden = true;
      part("tv-line").textContent = `Archive · ${words}`;
      const key = month, files = months!;
      const view = await archivePanels().catch(() => undefined);
      if (!current()) return;
      if (!view) { page.hidden = false; trouble("month", () => showPlace()); return; }
      const numbers = await view.monthView.show(areas, files, key, area);
      if (!current()) return;
      page.hidden = false;
      if (!numbers) return;
      monthNumbers = numbers;
      drawMarks();
      return;
    }
    monthView?.hide();
    showFilters();
    showNear();
    const other = land === "other", seasonal = time.key === "season", filtered = filtering();
    part("tv-line").textContent = [seasonal ? "This season" : `The ${time.words}`,
      ...(filtered ? [`only ${filterWords(filters).join(", ")}`] : [])].join(", ");
    const loading = part("loading-count");
    part("summary").hidden = true;
    lists.clear();
    loading.hidden = false;
    loading.textContent = "Loading hotspots…";
    doneWaiting();
    doneWaiting = sayWhenSlow(loading);
    part("status").textContent = "";
    part("steady-line").hidden = true;
    lastSeen(part, time);
    const weatherHere = district && !seasonal;
    part("weather").hidden = !weatherHere;
    if (weatherHere) void weather(part, areas, area, again => again ? names.catch(() => { void readNames(); return names; }) : names, current);
    let summary;
    try {
      summary = await (area ? areas.summary(area) : areas.india());
    } catch {
      if (!current()) return;
      if (!area) { failed(true); return; }
      doneWaiting();
      loading.textContent = "Couldn’t load the numbers for this place.";
      part("status").textContent = loading.textContent;
      return;
    }
    // The page draws again when the last 24 hours have come.
    if (!current() || waiting()) return;
    doneWaiting();
    if (groupsAvailable && !older) keepPublication("map", pointerUrl(endpoint, location.href).href, areas.version.snapshot);
    const found = !seasonal && !other && groupsAvailable ? matching(area) : undefined;
    const fires = found && possibleFires(found);
    const number = filtered ? fires?.length : total(summary, time.period, other);
    if (number === undefined) {
      loading.textContent = "The count for this time is unavailable.";
      part("status").textContent = loading.textContent;
      return;
    }
    loading.hidden = true;
    part("summary").hidden = false;
    drawBig(part("count"), formatCount(number));
    part("unit").textContent = filtered ? number === 1 ? "possible fire matches" : "possible fires match"
      : `${number === 1 ? "hotspot" : "hotspots"} ${other ? "on other land" : "in forest or tree cover"}`;
    part("status").textContent = `${name}: ${formatCount(number)} ${part("unit").textContent}, ${time.words}${!number ? ". This does not rule out fire." : ""}`;
    const alternate = total(summary, time.period, !other);
    const elsewhere = other ? "in forest or tree cover" : "on other land";
    part("swap").hidden = !other && alternate === undefined;
    // Beside a number of possible fires, the other land still counts hotspots.
    part("swap").textContent = alternate === undefined ? `See hotspots ${elsewhere}`
      : `${formatCount(alternate)} ${filtered ? alternate === 1 ? "hotspot " : "hotspots " : ""}${elsewhere}`;
    if (filtered) {
      const steady = found!.filter(item => item.steady).length;
      part("steady-line").hidden = !steady;
      part("steady-line").textContent = `${formatCount(steady)} steady heat ${steady === 1 ? "place also matches" : "places also match"}. This may be an industrial site.`;
    } else if (!other) showSteady(part("steady-line"), groups, time, number, area);
    sheets.official(alertsAvailable ? alerts : undefined, area);
    part("caution").hidden = part("quiet").hidden = number !== 0;
    part("another").textContent = time.key === "7d" ? "See the last 24 hours" : "See the last 7 days";
    part("days-section").hidden = !seasonal;
    if (seasonal) void season(part, areas, summary, time, current, area).catch(() => {
      if (current()) part("comparison").textContent = "The comparison is unavailable.";
    });

    const showTimes = district && !seasonal && !other && number > 0;
    part("observations").hidden = !showTimes;
    if (number && !other && !seasonal) {
      if (filtered || !area && found?.reduce((sum, item) => sum + hotspots(item), 0) === number) {
        const latest = (filtered ? fires : found)?.reduce((a, b) => Date.parse(a.last) > Date.parse(b.last) ? a : b);
        lastSeen(part, time, latest?.last);
      }
      if (area && (showTimes || time.key === "24h" && !filtered)) void localTimes(area, number, current);
    }
    const rows = district && !other ? (found ?? (seasonal ? matching(area) : [])).map(groupRow) : [];
    lists.show({ areas, states, place: area, period: time.period, other, summary, matches: filtered ? fires : undefined, groups: rows, zero: !number });
  }

  async function showLarge(current: () => boolean) {
    largeHost!.hidden = false;
    part("large-coverage").onclick = () => part("info").click();
    try {
      const { largePanel } = await (largeModule ??= import("./large").catch(error => { largeModule = undefined; throw error; }));
      if (!current()) return;
      part("retry-fires").onclick = null;
      large ??= largePanel(largeHost!, {
        choose: chooseLarge,
        season: year => { largeYear = year; render(true); },
        place: (state, district) => void (async () => {
          const next = state ? await placeByCode(areas, district ? `${state}-${district}` : state) : undefined;
          await choosePlace(next, true);
        })().catch(() => trouble("districts", () => render())),
        showed: ({ count, last, date }) => {
          largeReady = true;
          const number = formatCount(count);
          panel.silent(`${number} ${part("large-unit").textContent}.`);
          part("status").textContent = `${number} ${part("large-unit").textContent}.`;
          part("cutoff").textContent = month ? monthWords(months!, month) : "Map · " + timeLabel(date).replace(", ", " · ");
          lastSeen(part, time, last, part("large-last"));
          part("large-coverage").hidden = Boolean(month);
          showNear();
          drawMarks();
        },
      });
      const accepted = filtering() ? new Set(matching().flatMap(item => item.event ?? [])) : undefined;
      await large.show({ areas, month, months, place, time, year: largeYear, find,
        accept: accepted && (item => accepted.has(item.id)) });
    } catch {
      if (!current()) return;
      largeReady = false;
      drawMarks();
      if (!large) {
        part("loading-fires").textContent = "Couldn’t load the fires.";
        const retry = part("retry-fires");
        retry.hidden = false;
        retry.onclick = () => void showPlace();
      }
    }
  }

  function fitFire(at: [number, number]) {
    if (!canvas) return;
    ownMove = true;
    // On a phone the picture selector sits at the top and the tools sit along the right edge.
    const room = phone.matches ? { top: 92, right: 64, bottom: 12, left: 16 } : undefined;
    canvas.fit(roomAround([at]), false, room);
  }

  const fireId = () => fireTemplate ? new URLSearchParams(location.search).get("fire")?.trim().toUpperCase() : undefined;
  const overview = [placeView, groupView, alertView, spotView];

  function drawNearbyRing(at?: NearbyPoint) {
    ringAt = at;
    if (!ring && at && canvas && nearbyTools) ring = nearbyTools.nearbyRing(canvas);
    ring?.(at);
  }

  function clearNearby() {
    if (!nearby) return;
    nearby = undefined;
    if (nearbyView) {
      overview.splice(overview.indexOf(nearbyView), 1);
      nearbyView.remove();
      nearbyView = undefined;
    }
    if (!fire) drawNearbyRing();
  }

  /** A link that names a point starts its history while the map finds the district. */
  async function nearbyAhead(version: PublishedVersion, address: string) {
    if (!version.snapshot.seen_before) return;
    void import("./nearby-panel").then(tools => { nearbyTools ??= tools; }).catch(() => { /* Asked again with the panel. */ });
    const { nearbyHistory, nearbyPoint } = await import("../../lib/fire-map/nearby-history");
    const at = nearbyPoint(address);
    if (at) await nearbyHistory(version, at);
  }

  async function locateNearby(at: NearbyPoint) {
    if (!canvas || !areas.version.snapshot.seen_before) return;
    const original = await canvas.placeAt(...at);
    if (!original) return;
    const data = await import("../../lib/fire-map/nearby-history");
    const rounded = data.roundedPoint(at);
    const found = at.some((value, i) => value !== rounded[i]) ? await canvas.placeAt(...rounded) : original;
    if (!found) return;
    const state = areas.index.states.find(item => item.lgd_code === found.state);
    if (!state) return;
    const district = found.district && (await areas.districts(state)).find(item => item.lgd_code === found.district);
    nearbyTools ??= await import("./nearby-panel");
    return { at: rounded, address: data.pointAddress(rounded), state,
      district: district ? { ...district, state_lgd_code: state.lgd_code } : state };
  }

  function showNearby(focus = false) {
    if (!nearby || !nearbyTools) return;
    const { at, state, district } = nearby;
    if (!nearbyView) {
      ++turn;
      nearbyView = nearbyTools.pointPanel(areas.version, at, displayPlace(district.name), displayPlace(state.name),
        () => void choosePlace(district, true));
      overview.push(nearbyView);
      part("panel").append(nearbyView);
    }
    for (const view of overview) view.hidden = view !== nearbyView;
    document.title = `Place in ${displayPlace(district.name)} | Open FIMRA`;
    if (ringAt !== at) drawNearbyRing(at);
    if (focus) {
      resetScroll();
      nearbyView.querySelector<HTMLElement>("[data-panel-title]")!.focus({ preventScroll: true });
    }
  }

  function fitNearby(at: NearbyPoint) {
    canvas?.jump({ lng: at[0], lat: at[1], zoom: phone.matches ? 9.4 : 10.4 });
  }

  function fitOpenFire(bounds: Bounds, instant = false) {
    if (!canvas) return;
    const [west, south, east, north] = bounds;
    const middle: [number, number] = [(west + east) / 2, (south + north) / 2];
    const margin = Math.max(.005, (east - west) * .2, (north - south) * .2);
    ownMove = true;
    canvas.fit(west === east && south === north ? roomAround([middle])
      : [west - margin, south - margin, east + margin, north + margin], instant,
    phone.matches ? { top: 14, right: 72, bottom: 14, left: 16 } : { top: 72, right: 92, bottom: 118, left: 20 });
  }

  function nameFireBack() {
    if (!fire) return;
    const back = fire.panel.querySelector("[data-fire-back] span")!;
    const where = fire.panel.querySelector("[data-fire-state]")!;
    if (!where.textContent && !where.nextSibling && place) where.textContent = displayPlace(place.name);
    back.textContent = history.state?.fromFire ? "Previous fire" : place ? displayPlace(place.name)
      : history.state?.fireBack ? group ? "Hotspots here" : spot ? "Fires here" : "India"
        : fire.up?.label ?? "India";
    fire.panel.toggleAttribute("data-state-in-back", back.textContent === (fire.up?.label ?? where.textContent));
  }

  function drawFire() {
    if (!fire) return;
    const official = alertsShown();
    const key = part("legend");
    keyTrees = treeCoverShown();
    if (fire.drawing) fireTools?.fireKey(key, fire.drawing, official.some(item => item.shapes), Boolean(here), keyTrees);
    else key.replaceChildren();
    if (!canvas) return;
    if (fire.drawing && fireTools) (fireLayer ??= fireTools.fireLayer(canvas.map)).show(fire.drawing);
    void drawCells();
    void drawAlerts(official);
  }

  function dockFireKey() {
    const fold = part<HTMLDetailsElement>("fire-key-summary");
    const key = part("legend"), credit = part("credit-line");
    if (fire && phone.matches) {
      fold.append(key, credit);
      fold.hidden = false;
    } else {
      part("map-key").append(key);
      stage.append(credit);
      fold.open = false;
      fold.hidden = true;
    }
  }

  function leaveFire() {
    if (!fire) return;
    fire.panel.remove();
    fire = undefined;
    drawNearbyRing(nearby?.at);
    root.removeAttribute("data-one-fire");
    labelHome();
    dockFireKey();
    part("pass-control").replaceChildren();
    fireLayer?.show();
    if (canvas) {
      canvas.map.resize();
      canvas.map.setLayoutProperty("alert-signs", "visibility", "visible");
    }
  }

  function showFire(id: string, seed?: Seed, returnTo?: string) {
    if (fire?.id === id) return;
    leaveFire();
    ++turn;
    sheets.close();
    const panel = fireTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
    const record: OpenFire = { id, panel, seed: seed ?? fireSeeds.get(id), restored: Boolean(history.state?.camera) };
    fire = record;
    drawNearbyRing();
    labelHome();
    part("panel").append(panel);
    root.setAttribute("data-one-fire", "");
    delete document.documentElement.dataset.coldFire;
    dockFireKey();
    const heading = panel.querySelector<HTMLElement>("[data-panel-title]")!;
    heading.textContent = record.seed?.title ?? "Possible fire";
    panel.querySelector("[data-fire-state]")!.textContent = record.seed?.where ?? "";
    nameFireBack();
    for (const view of overview) view.hidden = true;
    part("start").hidden = part("failed").hidden = true;
    const back = panel.querySelector<HTMLButtonElement>("[data-fire-back]")!;
    back.onclick = () => {
      if (history.state?.fireBack) history.back();
      else {
        const url = new URL(location.href);
        url.searchParams.delete("fire");
        if (!url.hash && record.up) url.hash = `place=${record.up.state}`;
        history.replaceState(null, "", url);
        void onHistory();
      }
    };
    const share = panel.querySelector<HTMLButtonElement>("[data-fire-share]")!;
    share.onclick = () => void copyLink(location.href, panel.querySelector("[data-share-status]")!, "Address copied.");
    resetScroll();
    heading.focus({ preventScroll: true });
    document.title = `${heading.textContent} | Open FIMRA`;
    if (phone.matches && stage.getBoundingClientRect().bottom <= 0) stage.scrollIntoView();
    clearFireMap();
    if (record.seed?.point && !record.restored) {
      const [lng, lat] = record.seed.point;
      fitOpenFire([lng, lat, lng, lat]);
    }
    drawFire();

    const current = () => fire === record;
    const wait = panel.querySelector<HTMLElement>("[data-fire-wait]")!;
    const retry = panel.querySelector<HTMLButtonElement>("[data-fire-retry]")!;
    async function loadFire() {
      retry.hidden = true;
      wait.textContent = "Loading this fire…";
      const done = sayWhenSlow(wait);
      try {
        const module = await (fireModule ??= import("../fire").catch(error => { fireModule = undefined; throw error; }));
        if (!current()) return;
        fireTools = module;
        const url = new URL(location.href);
        const key = new URLSearchParams(url.hash.slice(1)).get("place");
        await module.fireBoard(panel, id, { current, share, stage, returnTo, steps: part("pass-control"),
          month: url.searchParams.get("window") ?? undefined,
          state: url.searchParams.get("state") ?? (key?.split("-")[0] || undefined),
          window: url.searchParams.get("window") ?? "24h",
          point: record.seed?.point,
          parent: (state, label) => { record.up = { state, label }; nameFireBack(); },
          merged: next => {
            record.id = next;
            const canonical = new URL(location.href);
            canonical.searchParams.set("fire", next);
            history.replaceState(history.state, "", canonical);
          },
          fit: bounds => {
            record.bounds = bounds;
            if (!record.restored) fitOpenFire(bounds, true);
          },
          draw: drawing => { record.drawing = drawing; drawFire(); },
          nearby: async (at, bounds) => {
            if (at) nearbyTools ??= await import("./nearby-panel");
            if (!current()) return;
            drawNearbyRing(at);
            if (at && bounds && canvas) {
              const view = canvas.map.getBounds();
              if (!view.contains([bounds[0], bounds[1]]) || !view.contains([bounds[2], bounds[3]])) fitNearby(at);
            }
          },
        });
      } catch {
        if (!current()) return;
        wait.textContent = "Couldn’t load this fire.";
        retry.hidden = false;
      } finally { done(); }
    }
    retry.onclick = () => void loadFire();
    void loadFire();
  }

  function clearFireMap() {
    drawParkOutline();
    offerWeek("", Boolean(canvas));
    drawMonth();
    pointView = "";
    if (!canvas) return;
    canvas.map.resize();
    canvas.setMarks([], false);
    canvas.setPoints([], () => undefined, age);
    canvas.choose();
    canvas.map.setLayoutProperty("alert-signs", "visibility", "none");
  }

  function chooseFire(id: string, seed?: Seed, trigger?: HTMLElement) {
    if (fire?.id === id) return;
    const map = canvas?.map, center = map?.getCenter();
    const camera = center && { lng: center.lng, lat: center.lat, zoom: map!.getZoom() };
    if (seed) fireSeeds.set(id, seed);
    const idToReturn = ++returnId;
    const panel = part("panel");
    returns.set(idToReturn, { focus: trigger, view: overview.find(view => !view.hidden), top: panel.scrollTop,
      sideTop: panel.parentElement!.scrollTop, url: location.href });
    history.replaceState({ ...history.state, fireReturn: idToReturn, camera }, "", location.href);
    const url = new URL(location.href);
    url.searchParams.delete("at");
    url.searchParams.set("fire", id);
    history.pushState({ fireBack: true, fromFire: Boolean(fire) }, "", url);
    showFire(id, seed);
    countAction("Fire opened");
  }

  function openFireLink(event: MouseEvent) {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
    if (!anchor || anchor.target) return;
    const url = new URL(anchor.href);
    const id = url.searchParams.get("fire");
    if (!id || url.origin !== location.origin || url.pathname !== location.pathname) return;
    event.preventDefault();
    // A mark in a past month may have only that month's facts.
    const title = anchor.dataset.fireName;
    chooseFire(id, title ? { title } : undefined, anchor);
  }

  function chooseLarge(id?: string, item?: ListedFire, button?: HTMLButtonElement) {
    if (id) {
      item ??= large?.item(id);
      chooseFire(id, item && { title: item.districtName ? `Possible fire in ${displayPlace(item.districtName)}` : undefined,
        where: item.stateName ? displayPlace(item.stateName) : place && displayPlace(place.name), point: item.at }, button);
      return;
    }
    render(true);
    resetScroll();
  }

  function showFilters() {
    const words = extra(), line = part("filter-line"), id = part("find-fire");
    if (id) id.hidden = !largeMode();
    filterButton.textContent = words.length ? `Filters · ${words.length}` : "Filters";
    line.hidden = !words.length;
    part("scope").hidden = !filtering();
    part("time-scope").hidden = !place || !isDistrict(place);
    line.querySelector("span")!.textContent = filtering() || waiting() ? `Only ${words.join(", ")}`
      : filtersApply() ? "Filters are unavailable. Showing all hotspots."
      : "Your filters work with 24 hours and 7 days, in forest or tree cover.";
    if (largeMode() || waiting()) panel.silent("Loading…");
    else if (groupsAvailable && land === "tree" && time.key !== "season") {
      const shown = matching(place);
      panel.count(shown, timedGroups().filter(item => !place || inArea(item, place)).length, possibleFires(shown).length);
    }
    else panel.silent("");
    void panel.showPlace(place).then(() => loaded("districts"), () => trouble("districts", showFilters));
  }

  /** Name the closest possible fire while the panel shows the place the person is in. */
  function showNear() {
    const section = part("near");
    section.hidden = !here || !place || placeKey(place) !== herePlace;
    if (section.hidden) return;
    const { spot, within } = here!;
    const state = isDistrict(place!) && stateOf(place!);
    part("near-words").textContent = `You are in ${displayPlace(place!.name)}${state ? `, ${displayPlace(state.name)}` : ""}`;
    if (largeMode()) {
      const nearest = nearestFire(spot, large?.positions() ?? []);
      fillRows(part("near-rows"), nearest ? [{ label: "Nearest large possible fire in forest or tree cover",
        note: wayTo(spot, [nearest.lon, nearest.lat]), choose: button => chooseLarge(nearest.id, undefined, button) }] : []);
      return;
    }
    if (waiting()) { part("near-rows").replaceChildren(); return; }
    // The nearby fire list uses this week's groups even when the map shows the season.
    const inTime = time.key === "season" ? undefined : nearestFire(spot, matching());
    const nearest = inTime ?? nearestFire(spot, groups.filter(item => passes(item, false)));
    const rough = within > 5 ? `, give or take ${Math.round(within)} km` : "";
    fillRows(part("near-rows"), nearest ? [{ label: inTime ? "Nearest possible fire in forest or tree cover"
        : `${time.key === "24h" ? "None in the last 24 hours. " : ""}Nearest this week, in forest or tree cover`,
      note: `${wayTo(spot, [nearest.lon, nearest.lat])}${rough}, seen ${ago(nearest.last)}`, choose: button => chooseGroup(nearest, button) }] : []);
  }

  function showGroup() {
    ++turn;
    const item = group!;
    placeView.hidden = alertView.hidden = spotView.hidden = true;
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
      ["Hotspots", formatCount(item.hotspots) + (time.key === "24h" && hotspots(item) !== item.hotspots ? `, ${formatCount(hotspots(item))} in the last 24 hours` : "")],
      ...(item.area_km2 ? [["Area of the satellite pixels", `${item.area_km2.toFixed(item.area_km2 < 10 ? 1 : 0)} sq km`] as [string, string]] : []),
      ["Tree cover", `${item.tree_cover_share}%`],
      ...(item.frp_mw_max !== undefined ? [["Highest heat output", `${item.frp_mw_max} MW`] as [string, string]] : []),
    ];
    part("facts").replaceChildren(...facts.map(([label, value]) => {
      const row = element("div");
      row.append(element("dt", label), element("dd", value));
      return row;
    }));
    part("outline-note").textContent = `Facts cover the last 7 days. ${item.outline ? "The outline shows satellite pixels, not the burned edge."
      : "This sensor sees pixels about 1 km wide, so there is no outline."} The position is the middle of the hotspots.`;
    const recordLink = part<HTMLAnchorElement | HTMLTemplateElement>("fire");
    const fire = item.event ? setLink(recordLink, firePageHref(item.event)) : recordLink;
    fire.hidden = true;
    const at = markOf(item);
    groupView.querySelector("[data-at]")!.textContent = positionText(at);
    const share = (address: string) => bindPosition(part("group-position"), at, { title: part("group-title").textContent!, address,
      message: `${part("group-title").textContent}${item.district && item.state ? ", " + displayPlace(item.state) : ""}. Last seen by satellite ${timeLabel(item.last)}.` });
    share(mapLink(item));
    part("status").textContent = `${part("group-title").textContent}, last seen ${ago(item.last)}`;
    document.title = `${part("group-title").textContent} | Open FIMRA`;
    showCloser();
    part("behind").hidden = root.querySelector<HTMLElement>("[data-again=behind]")!.hidden = true;
    if (!dossierEnabled) return;
    const current = turn;
    void ask(root, "behind", async () => {
      let fires: Behind[] = [];
      try { fires = await firesBehind(item, areas.version.hotspotEvent, () => areas.version.weekPoints(boxOf(groupBounds(item)))); }
      finally {
        if (current === turn) fire.hidden = !item.event || fires.length > 0;
      }
      if (current !== turn) return;
      if (fires.length) return showBehind(item, fires);
      // The page of a fire stays when the mark is gone from the map.
      if (item.event) share(new URL(firePageHref(item.event), location.href).href);
    });
  }

  /** List every fire that the chosen mark stands for. */
  function showBehind(item: FireGroup, fires: readonly Behind[]) {
    const section = part("behind"), number = formatCount(fires.length);
    const counted = fires.reduce((sum, fire) => sum + fire.hotspots, 0), others = item.hotspots - counted;
    section.querySelector("h2")!.textContent = `${number} possible fires in this mark`;
    fillBehind(fires.map(fire => ({ label: fire.district ? displayPlace(fire.district) : "District not known",
      detail: fire.last && `Last seen ${ago(fire.last)}`, href: firePageHref(fire.event), count: fire.hotspots })));
    part("behind-sum").textContent = (others > 0 ? `${formatCount(item.hotspots)} hotspots in the last 7 days: ${formatCount(counted)} in these fires and ${formatCount(others)} in no fire record.`
      : `These are all ${formatCount(item.hotspots)} hotspots of the last 7 days.`)
      + " A fire can reach outside this mark, so its page can show more hotspots or another district.";
    section.hidden = false;
    part("group-title").textContent = part("group-title").textContent!.replace("Possible fire in", "Possible fires in");
    part("status").textContent = `${part("group-title").textContent}, last seen ${ago(item.last)}. ${number} possible fires in this mark`;
    return section;
  }

  async function showAlert() {
    const current = ++turn, item = alert!;
    placeView.hidden = groupView.hidden = spotView.hidden = true;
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
    setLink(part<HTMLAnchorElement | HTMLTemplateElement>("alert-source"), item.url);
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

  function resetScroll() {
    const content = part("panel");
    content.scrollTop = content.parentElement!.scrollTop = 0;
  }

  function chooseAlert(item: OfficialAlert, fromList = false) {
    leaveFire();
    clearNearby();
    group = undefined;
    layer("alerts").checked = true;
    render(true, item);
    resetScroll();
    if (fromList) alertView.querySelector<HTMLElement>("[data-panel-title]")!.focus({ preventScroll: !phone.matches });
    return fitAlert(item);
  }

  const groupBounds = (item: FireGroup) => roomAround(item.outline?.flat(2) ?? [[item.lon, item.lat]]);
  const showCloser = () => { part("closer").hidden = !canvas || canvas.map.getZoom() >= closeZoom; };

  const seasonHeat = () => !month && time.key === "season" && !largeMode() && land === "tree";
  function heatMonths() {
    if (parkMonthsInView) return parkMonthsInView.filter(key => months?.has(key));
    if (month) return [month];
    if (!seasonHeat() || !months) return [];
    const from = `${areas.index.current_season}-11`, to = istDate(Date.parse(areas.index.as_of)).slice(0, 7);
    return months.rows.filter(row => row.month >= from && row.month <= to).map(row => row.month);
  }

  /** List what the satellites saw around a point in the chosen period. */
  function openSpot(next: Spot) {
    clearNearby();
    spot = next;
    ++turn;
    placeView.hidden = groupView.hidden = alertView.hidden = true;
    spotView.hidden = false;
    part("spot-back").querySelector("span")!.textContent = park?.name ?? (place ? displayPlace(place.name) : "Back to the map");
    const keys = heatMonths(), files = months!, season = seasonHeat();
    void archivePanels().then(({ spots }) => { if (spot === next && !fire) void spots.show(areas, files, keys, season, next); },
      () => trouble("month", () => openSpot(next)));
  }
  function closeSpot() {
    spot = undefined;
    spots?.hide();
  }

  let monthDrawn = "";
  /** Give the map the dots of the chosen period. */
  function drawMonth() {
    if (!canvas) return;
    const keys = largeMode() || fire || !months ? [] : heatMonths();
    const wanted = months?.rows.filter(item => keys.includes(item.month)).map(item => item.file).join() ?? "";
    if (wanted === monthDrawn) return;
    monthDrawn = wanted;
    const from = months!;
    canvas.setMonth(wanted ? (zoom, x, y) => monthTile(from, keys, zoom, x, y,
      { colour: css("past"), edge: css("map-edge"), scale: tv.on() ? 1.4 : 1 }) : undefined);
  }

  /** Every change of the view closes an open alert, unless it says which one stays. */
  function render(push = false, open?: OfficialAlert) {
    sheets.close();
    alert = month ? undefined : open;
    if (!spot || (!month && !parkWindow && !seasonHeat())) closeSpot();
    if (monthNumbers?.summary.month !== month || !month) monthNumbers = undefined;
    root.toggleAttribute("data-past", Boolean(month || parkWindow));
    root.toggleAttribute("data-large", largeMode());
    showMode?.(largeMode() ? "large" : "hotspots");
    if (!largeMode() || group || alert) { largeReady = false; large?.hide(); }
    showTime(month || parkWindow ? "" : time.key);
    monthPick.show(parkWindow ?? month, parkWindow ?? askedMonth);
    showBackground();
    drawParkOutline();
    drawMarks();
    labelHome();
    if (fire) {
      nameFireBack();
      showFilters();
      address(false);
      return;
    }
    canvas?.setFocus(place ? `${isDistrict(place) ? "district" : "state"}-${place.lgd_code}` : "");
    canvas?.choose(group?.id);
    if (nearby) showNearby(push);
    else if (spot) openSpot(spot);
    else if (group) showGroup();
    else if (alert) void showAlert().then(() => loaded("alert"), () => trouble("alert", () => render(false, alert)));
    else {
      failed(false);
      void showPlace();
    }
    address(push);
    if (waiting()) void readDay();
  }

  const daySeenFrom = async (from: Areas, of: typeof groupOf) => seenIn(await from.version.dayPoints("points"), of);
  let dayAsked: Areas | undefined;
  async function readDay() {
    const from = areas;
    if (dayAsked === from) return;
    dayAsked = from;
    const seen = await daySeenFrom(from, groupOf).catch(() => undefined);
    if (from !== areas) return;
    dayAsked = undefined;
    daySeen = seen;
    dayFailed = !seen;
    if (dayFailed) trouble("filters", () => { dayFailed = false; render(false, alert); });
    render(false, alert);
  }

  const inPlace = (point: HotspotFeature) => !place
    || (isDistrict(place) ? point.properties.district_lgd_code : point.properties.state_lgd_code) === place.lgd_code;
  const isSteady = (id: string) => Boolean(groupOf.get(id)?.steady);
  const weekHost = part("week"), play = part<HTMLButtonElement>("play-open");
  let week: ReturnType<typeof import("./week")["weekPlayer"]> | undefined;
  let weekView = "", weekReady = false, readingWeek = false;
  function offerWeek(next: string, ready: boolean) {
    weekView = next;
    weekReady = ready;
    if (week) week.offer(next, ready);
    else {
      weekHost.hidden = !next;
      play.disabled = !ready || readingWeek;
    }
  }
  play.onclick = async () => {
    if (week || !weekReady || readingWeek) return;
    play.disabled = readingWeek = true;
    try {
      const { weekPlayer } = await import("./week");
      week = weekPlayer(weekHost, {
        cutoff: () => largeMode() ? large?.series().cutoff ?? cutoff : cutoff,
        large: largeMode,
        points: async (): Promise<PlaybackPoint[]> => {
          if (largeMode()) return (large?.series().fires ?? []).map(item => ({
            geometry: item.at ? { type: "Point", coordinates: item.at } : null,
            properties: { observed_at: item.last, hotspot_id: item.id },
          }));

          const points = await areas.version.weekPoints(weekBox(place));
          return points.filter(point => inPlace(point) && pointPasses(point.properties.hotspot_id));
        },
        draw: (points, before) => canvas?.setDay(points, before, isSteady),
        playing: on => {
          playing = on;
          if (!on) canvas?.setDay();
          drawMarks();
        },
      });

      play.onclick = null;
      week.offer(weekView, weekReady);
      if (weekView && weekReady) void week.load();
    } catch {
      play.querySelector("span")!.textContent = "Couldn’t load the week. Try again";
      play.disabled = !weekReady;
    } finally { readingWeek = false; }
  };

  // On a phone the player sits under the map. On a wide screen it would cover the south, so it goes in the panel.
  const placeWeek = () => {
    const player = part("week");
    if (largeMode()) {
      const host = part("large-week");
      if (player.parentElement !== host) host.append(player);
    } else if (phone.matches) {
      const key = part("map-key");
      if (key.nextElementSibling !== player) key.after(player);
    } else {
      const days = part("days-section");
      if (days.previousElementSibling !== player) days.before(player);
    }
  };
  placeWeek();
  phone.addEventListener("change", placeWeek);

  let keyTrees = false, noMap = false;
  const treeCoverShown = () => layer("trees").checked && !pictureShown && (canvas?.treesShown() ?? true);
  function drawMarks() {
    if (fire) { drawFire(); return; }
    if (!areas) return;
    drawMonth();
    placeWeek();
    const directory = largeMode() && !group;
    if ((month || parkWindow) && !directory) return drawMonthMarks();
    const timed = !noMap && !month && time.key === "7d" && land === "tree" && !group && !alert;
    const steady = directory && !month && time.key !== "season" && steadyShown()
      ? timedGroups().filter(item => item.steady) : [];
    const fires = directory ? large?.marks() ?? [] : [];
    const otherLevel = cellLevel();
    offerWeek(timed ? `${directory ? "large" : "hotspots"} ${place ? placeKey(place) : "india"} ${find} ${choices()}` : "",
      Boolean(canvas && (!directory || largeReady)));
    const key = part("legend");
    if (playing) key.replaceChildren(keyItem("day", "This day"), keyItem("before", "The day before"),
      ...(steadyShown() && !directory ? [keyItem("steady", "Steady heat")] : []));
    else if (directory) {
      const ages = new Set(fires.map(item => item.age));
      const entries = [["day", "Last 24 hours"], ["days", "1–3 days"], ["week", "3–7 days"],
        ["past", month ? monthWords(months!, month) : "Earlier"]];
      key.replaceChildren(...entries.flatMap(([kind, word], at) => ages.has(at as Mark["age"]) ? [keyItem(kind, word)] : []));
      if (steady.length) key.append(keyItem("steady", "Steady heat"));
    } else if (time.key === "season") key.replaceChildren(...(heatMonths().length
      ? [keyItem("past", "Heat since 1 Nov"), element("span", "Dots can overlap", "several")]
      : [element("span", "The hotspot map for this season is unavailable.")]));
    else if (land === "other") key.replaceChildren(...(otherLevel ? [keyItem("cell day", "Last 24 hours"),
      ...(time.key === "7d" ? [keyItem("cell days", "1–3 days"), keyItem("cell week", "3–7 days")] : []),
      element("span", `Areas about ${cellWidths[otherLevel]} km wide, not exact places`)]
      : [element("span", "Hotspots on other land are counted as a total only.")]));
    else key.replaceChildren(keyItem("day", "Last 24 hours"), ...(time.key === "7d" ? [keyItem("days", "1–3 days"), keyItem("week", "3–7 days")] : []),
      ...(steadyShown() ? [keyItem("steady", "Steady heat")] : []));
    const official = alertsShown();
    if (official.some(item => item.shapes)) {
      const sign = keyItem("alert", "Official pre-fire alert");
      sign.dataset.official = "";
      key.append(sign);
    }
    keyTrees = treeCoverShown();
    if (keyTrees) key.append(keyItem("trees", "Tree cover"));
    if (here) key.append(keyItem("here", "You"));
    if (nearby) key.prepend(keyItem("nearby-ring", "5 km around tapped point"));
    if (park) key.append(parkLegend());
    if (directory) key.append(element("span", "Dots can overlap", "several"));
    else if (!nearby && !playing && time.key !== "season" && land === "tree") key.append(element("span", "A mark can hold several hotspots", "several"));
    if (!canvas) return;
    const day = time.key === "24h" && !month;
    const marks: Mark[] = directory ? [...fires, ...steady.map((item): Mark => ({
      group: { id: item.id, lon: day ? item.day?.lon ?? item.lon : item.lon, lat: day ? item.day?.lat ?? item.lat : item.lat, steady: true },
      count: 1, age: age(item.last),
    }))] : time.key === "season" || land === "other" ? [] : timedGroups().filter(item => passes(item))
      .map(item => ({ group: item, count: hotspots(item), age: age(item.last) }));
    if (directory || !waiting()) canvas.setMarks(marks, day);
    void drawPoints();
    void drawCells();
    void drawAlerts(official);
  }

  const parkLegend = () => {
    const item = element("span", "Area we count");
    item.dataset.parkOutline = "";
    return item;
  };

  /** The large fires of the chosen state or district stand above the dots of the month. */
  function drawMonthMarks() {
    offerWeek("", Boolean(canvas));
    const fires = dossierEnabled && place && monthNumbers?.fires || [];
    keyTrees = treeCoverShown();
    const words = month && months ? `Heat in ${monthWords(months, month)}`
      : parkWindow === "2023-24" ? "2023–24 part season"
      : parkSeasons.find(({ key }) => key === parkWindow)?.label ?? "Past hotspots";
    part("legend").replaceChildren(keyItem("past", words), ...(fires.length ? [keyItem("large", "Large possible fire")] : []),
      ...(keyTrees ? [keyItem("trees", "Tree cover")] : []), ...(here ? [keyItem("here", "You")] : []), element("span", "Dots can overlap", "several"));
    if (park) part("legend").append(parkLegend());
    if (!canvas) return;
    canvas.setMarks(fires.map(({ id, at: [lon, lat] }): Mark => ({ count: 1, age: 3, group: { id, lon, lat } })), false);
    void drawPoints();
    void drawCells();
    void drawAlerts([]);
  }

  /** The alerts are about the coming days, so they are not part of the week that plays, or of a past month. */
  const alertsShown = () => layer("alerts").checked && !playing && !month && !parkWindow ? alerts.filter(inForce) : [];
  let alertsDrawn = "";
  async function drawAlerts(items: readonly OfficialAlert[]) {
    const wanted = items.map(item => item.id).join();
    if (wanted === alertsDrawn) return;
    alertsDrawn = wanted;
    try {
      const shapes = items.length ? await areas.version.officialAreas("areas") : undefined;
      // The canvas knows an alert by its place in the full list, which does not change with the layers.
      if (wanted !== alertsDrawn) return;
      canvas?.setAlerts(alerts.map(item => items.includes(item) && shapes?.get(item.id) || []));
      loaded("alert areas");
    } catch {
      alertsDrawn = "";
      trouble("alert areas", drawMarks);
    }
  }

  /** Everything that decides which marks show. */
  const choices = () => JSON.stringify([steadyShown(), filtering() && filters]);

  let pointView = "";
  async function drawPoints() {
    if (fire || !canvas || !areas || waiting() && !largeMode()) return;
    const near = (!largeMode() || Boolean(group)) && !month && !parkWindow && canvas.map.getZoom() >= closeZoom - .4 && land === "tree" && time.key !== "season";
    const bounds = canvas.map.getBounds();
    const box = [Math.floor(bounds.getWest()), Math.floor(bounds.getSouth()), Math.ceil(bounds.getEast()), Math.ceil(bounds.getNorth())].join(",");
    const wanted = [near && box, time.key, choices()].join();
    if (wanted === pointView) return;
    pointView = wanted;
    let points: HotspotFeature[] | undefined = [];
    try {
      if (near) points = await (time.key === "24h" ? areas.version.dayPoints("points") : areas.version.weekPoints(box));
    } catch { points = undefined; }
    if (wanted !== pointView) return;
    if (points) loaded("points");
    else { pointView = ""; trouble("points", drawPoints); }
    // Points of another view would be wrong here, so a failure takes them away.
    canvas.setPoints((points ?? []).filter(point => pointPasses(point.properties.hotspot_id)),
      id => groupOf.get(id), age);
  }

  const cellWidths = { 5: 17, 6: 6.5, 7: 2.5, 8: 1 };
  function cellLevel() {
    const files = areas?.version.snapshot.h3, zoom = canvas?.map.getZoom() ?? 0;
    if (files?.[7] && files[8]) return zoom < fineCellZoom ? 7 : 8;
    if (files?.[5] && files[6]) return zoom < 6.5 ? 5 : 6;
    return files?.[5] ? 5 : files?.[6] ? 6 : undefined;
  }
  let cellView = "";
  async function drawCells() {
    if (!canvas || !areas) return;
    const level = land === "other" && !fire && !month && !largeMode() && time.key !== "season" ? cellLevel() : undefined;
    const wanted = level ? `${level} ${time.key} ${areas.version.snapshot.version}` : "";
    if (wanted === cellView) return;
    cellView = wanted;
    card.hidden = true;
    canvas.setCells([]);
    if (!level) { loaded("cells"); return; }
    const day = time.key === "24h";
    try {
      const [file, { otherLand }] = await Promise.all([areas.version.areaCells(level), import("./cells")]);
      if (wanted !== cellView) return;
      canvas.setCells(otherLand(file, day));
      loaded("cells");
    } catch {
      if (wanted !== cellView) return;
      cellView = "";
      trouble("cells", drawCells);
    }
  }

  /** Move to the chosen place, or to India. The view the map leaves must not stay in the address. */
  function fitPlace(instant = false) {
    if (!canvas) return;
    ownMove = true;
    address(false);
    canvas.fit(park?.bounds ?? place?.map_bounds ?? india, instant);
  }

  function clearPark() {
    if (!park && !parkAsked) return;
    park = parkCatalogue = parkWindow = parkAsked = parkShape = parkMonthsInView = undefined;
    parkSeasons = [];
    monthPick.fill(months);
  }

  async function choosePlace(next: Place | undefined, fromList = false) {
    leaveFire();
    clearNearby();
    place = next;
    clearPark();
    group = spot = undefined;
    if (land === "other" && time.key === "season") land = "tree";
    render(true);
    fitPlace();
    resetScroll();
    if (fromList) part("name").focus({ preventScroll: !phone.matches });
  }

  function chooseGroup(next: FireGroup, button?: HTMLButtonElement) {
    if (fireTemplate && next.event) {
      const where = next.district ? displayPlace(next.district) : next.state ? displayPlace(next.state) : "India";
      chooseFire(next.event, { title: `${next.steady ? "Steady heat" : "Possible fire"} in ${where}`,
        where: next.state && displayPlace(next.state), point: markOf(next) }, button);
      return;
    }
    clearNearby();
    group = next;
    if (time.key === "24h" && !next.day) { time = times[1]; showTime(time.key); }
    render(true);
    countAction("Fire opened");
    resetScroll();
    if (!canvas) return;
    const [lon, lat] = markOf(next);
    if (button) {
      ownMove = true;
      canvas.fit(groupBounds(next));
      part("group-title").focus({ preventScroll: !phone.matches });
    } else if (!canvas.map.getBounds().contains([lon, lat])) canvas.map.panTo([lon, lat]);
  }

  async function chooseAt(stateCode: string, districtCode: string | null) {
    if (!areas) return;
    const current = place && stateOf(place)?.lgd_code;
    const state = areas.index.states.find(item => item.lgd_code === stateCode);
    if (!state) return;
    // The first tap opens the state. The next one opens a district in it.
    if (districtCode && (current === stateCode || canvas!.map.getZoom() >= 7.4)) {
      const district = (await areas.districts(state)).find(item => item.lgd_code === districtCode);
      if (fire) return;
      if (district) {
        const next = { ...district, state_lgd_code: stateCode };
        if (!place || placeKey(next) !== placeKey(place) || group || spot) await choosePlace(next);
        return;
      }
    }
    if (current !== stateCode || group || spot) await choosePlace(state);
  }

  const card = part("hover");
  document.addEventListener("pointerdown", () => { card.hidden = true; });
  function hover(what: string | null, x: number, y: number, middle?: [lat: number, lon: number]) {
    card.hidden = true;
    if (!what || fire) return;
    const [kind, code] = what.split(" ");
    let title = "", note = "";
    if (kind === "alert") {
      title = "Official pre-fire alert";
      note = `${agency(alerts[Number(code)])}, until ${timeLabel(alerts[Number(code)].expires)}`;
    } else if (kind === "cell") {
      title = `${formatCount(Number(code))} hotspot${code === "1" ? "" : "s"} on other land`;
      note = `In this area, ${time.words}`;
    } else if (kind === "group" && largeMode() && !group && !groupOf.get(code)?.steady) {
      const info = large?.hover(code);
      if (!info) return;
      ({ title, note } = info);
    } else if (kind === "group" && month) {
      const fire = monthNumbers?.fires.find(({ id }) => id === code);
      if (!fire) return;
      title = "Large possible fire";
      note = `${formatCount(fire.hotspots)} hotspots, last seen ${timeLabel(fire.last)}`;
    } else if (kind === "group") {
      const item = groupOf.get(code);
      if (!item) return;
      title = item.steady ? "Steady heat" : `${formatCount(hotspots(item))} hotspot${hotspots(item) === 1 ? "" : "s"}`;
      note = `${item.district ? displayPlace(item.district) + ", " : ""}last seen ${ago(item.last)}`;
    } else {
      const name = (kind === "state" ? labels?.states : labels?.districts)?.find(([id]) => String(id) === code)?.[1];
      if (!name) return;
      title = displayPlace(name);
      if (month) {
        const [, number] = kind === "state" ? monthNumbers?.summary.states.find(([id]) => id === code) ?? []
          : [, monthNumbers?.districts.find(item => item.code === code)?.hotspots];
        if (number !== undefined) note = `${formatCount(number)} hotspot${number === 1 ? "" : "s"} in forest or tree cover`;
      } else if (filtering()) {
        const number = possibleFires(matching()).filter(item => item[kind === "state" ? "state_lgd_code" : "district_lgd_code"] === code).length;
        note = `${formatCount(number)} possible fire${number === 1 ? " matches" : "s match"}`;
      } else if (states && kind === "state" && land === "tree") {
        const row = states.rows.find(([item]) => item.lgd_code === code);
        const number = row?.[states.periods.indexOf(time.period) + 1];
        if (typeof number === "number") note = `${formatCount(number)} hotspot${number === 1 ? "" : "s"} in forest or tree cover`;
      }
    }
    card.replaceChildren(element("b", title), ...(note ? [element("span", note)] : []));
    if (middle) {
      const [lat, lon] = middle;
      card.append(element("span", `Middle of this area: ${Math.abs(lat).toFixed(3)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lon).toFixed(3)}° ${lon < 0 ? "W" : "E"}`));
    }
    card.hidden = false;
    placeCard(card, stage, x, y);
  }

  function failed(show: boolean) {
    part("failed").hidden = !show || Boolean(fire);
    if (show && !fire) part("failed-note").textContent = largeMode() ? "Couldn’t load the fires." : "Couldn’t load the hotspots.";
    if (show) part("start").hidden = placeView.hidden = groupView.hidden = alertView.hidden = spotView.hidden = true;
    if (show && nearbyView) nearbyView.hidden = true;
    // Without the TV bar the usual page has the way out.
    if (show && !tv.on()) delete document.documentElement.dataset.tv;
  }

  /** Read the address. Older links used the same words for the time, the place and the view. */
  const parkParent = (selected: Park) => areas.index.states.find(state => state.lgd_code === selected.states[0]);

  async function readAddress() {
    const query = new URLSearchParams(location.search);
    clearNearby();
    const wanted = query.get("window") ?? "24h";
    const requestedPark = query.get("park") ?? undefined;
    if (requestedPark || parkAsked) await readPark(requestedPark);
    parkWindow = undefined;
    time = times.find(item => item.key === wanted) ?? (wanted === "168" ? times[1] : times[0]);
    askedMonth = isMonth(wanted) ? wanted : undefined;
    month = askedMonth && months?.has(askedMonth) ? askedMonth : undefined;
    spot = undefined;
    land = query.get("land") === "other" && time.key !== "season" && !month ? "other" : "tree";
    showTime(time.key);
    tour = query.get("tour") ?? "";
    if (tour !== "top" && !isPlaceList(tour)) tour = "";
    showTour();
    filters = park ? noFilters() : readFilters(query);
    if (park) {
      land = "tree";
      await archiveForPark(wanted);
    } else {
      parkMonthsInView = undefined;
      monthPick.fill(months);
    }
    largeYear = largeMode() && /^\d{4}$/.test(query.get("season") ?? "") ? Number(query.get("season")) : undefined;
    find = largeMode() ? (query.get("find") ?? "").trim().toUpperCase().slice(0, 64) : "";
    const findInput = part("find-fire")?.querySelector("input");
    if (findInput) findInput.value = find;
    if (largeMode()) land = "tree";
    panel.show(filters);
    const hidden = query.get("hide")?.split(",") ?? [];
    for (const name of layerNames) layer(name).checked = !hidden.includes(name);
    readBackground();
    const oldState = query.get("state"), oldDistrict = query.get("district");
    const code = new URLSearchParams(location.hash.slice(1)).get("place") ?? (oldState ? oldDistrict ? `${oldState}-${oldDistrict}` : oldState : null);
    const id = query.get("hotspot");
    group = id && !month ? groupOf.get(id) : undefined;
    // A link to an older hotspot can point outside the last 24 hours.
    if (group && time.key === "24h" && !group.day) { time = times[1]; showTime(time.key); }
    place = !park && isPlaceKey(code) ? await placeByCode(areas, code) : undefined;
    if (!park && !place && oldState && isPlaceKey(oldState)) place = await placeByCode(areas, oldState);
    if (!fire && !park && !group && query.has("at") && areas.version.snapshot.seen_before) {
      const { nearbyPoint } = await import("../../lib/fire-map/nearby-history");
      const at = nearbyPoint(query.get("at"));
      if (at) {
        await starting;
        nearby = await locateNearby(at);
        if (nearby) place = undefined;
      }
    }
    // The TV view and the first render change the address, so read where to start before them.
    const view = startingView();
    tv.set(query.get("tv") === "1");
    return { view, open: group ? undefined : alerts.find(item => item.id === query.get("alert") && inForce(item)) };
  }

  function startingView() {
    if (history.state?.camera) return history.state.camera as Camera;
    const values = (new URLSearchParams(location.search).get("view") ?? "").split(",").map(Number);
    return values.length === 3 && values.every(Number.isFinite) && Math.abs(values[1]) < 85 && !group && !place && !park
      ? { lng: values[0], lat: values[1], zoom: Math.min(closest() ?? 13, Math.max(2.5, values[2])) } : undefined;
  }

  let showBackground = () => {};
  const { indiaMap } = openPublication(endpoint, location.href);
  /** The fire or place that was known when the map started. */
  let startedAt: FireGroup | Place | undefined;
  let addressRead = false;
  let settled = false;
  /** The map does not wait for the hotspots. Go to what the address names once both are there. */
  function settle() {
    if (!canvas || !addressRead) return;
    part("tools").hidden = false;
    if (fire) {
      if (!settled) {
        const bounds = fire.bounds;
        const point = fire.seed?.point;
        const view = startingView();
        if (fire.restored && view) canvas.jump(view);
        else if (bounds) fitOpenFire(bounds, true);
        else if (point) fitOpenFire([point[0], point[1], point[0], point[1]], true);
      }
      clearFireMap();
      drawFire();
      settled = true;
      return;
    }
    drawParkOutline();
    drawMarks();
    canvas.setFocus(place ? `${isDistrict(place) ? "district" : "state"}-${place.lgd_code}` : "");
    canvas.choose(group?.id);
    canvas.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
    showCloser();
    if (settled) return;
    settled = true;
    const url = new URL(location.href);
    if (url.searchParams.get("near") === "1") {
      url.searchParams.delete("near");
      history.replaceState(history.state, "", url);
      part<HTMLButtonElement>("near-button").click();
    }
    if (alert) void fitAlert(alert);
    else if (nearby) fitNearby(nearby.at);
    else if (startedAt) return;
    else if (group) canvas.fit(groupBounds(group), true);
    else if (place || park) fitPlace(true);
  }
  async function startCanvas() {
    const view = startingView(), box = boundsFromHash(location.hash);
    const [{ makeMap }] = await Promise.all([import("./canvas"), nameFontReady()]);
    startedAt = group ?? place;
    const parkBounds = park?.bounds;
    const made = await makeMap(part("canvas"), indiaMap, {
      bounds: group ? groupBounds(group) : parkBounds ?? place?.map_bounds ?? (box ? [...box[0], ...box[1]] as Bounds : india),
      view: startedAt || parkBounds ? undefined : view,
      closest: closest(),
      mark: (id, all, at, km) => {
        if (fire) return;
        if (largeMode() && !group && !groupOf.get(id)?.steady) {
          large?.mark(id, all.filter(item => !groupOf.get(item)?.steady));
          return;
        }
        if (month) {
          const found = monthNumbers?.fires.find(item => item.id === id);
          if (found && fireTemplate && all.length === 1) {
            chooseFire(id, { point: found.at });
            return;
          }
          openSpot({ at: found?.at ?? at, km, fires: all, state: found?.state });
          if (found && all.length === 1) countAction("Fire opened");
          resetScroll();
          return;
        }
        const found = groupOf.get(id);
        if (found) chooseGroup(found);
      },
      ground: async (at, km, close) => {
        const from = months, keys = heatMonths();
        if (!areas || fire) return false;
        const before = turn;
        if (!largeMode() && from && keys.length && made.map.getZoom() >= exactZoom) {
          const [seen, spotPlace] = await Promise.all([readNear(from, keys, at, km), made.placeAt(...at)]);
          if (before !== turn || fire) return true;
          if (seen.length && keys.join() === heatMonths().join() && months === from) {
            openSpot({ at, km, fires: [], state: spotPlace?.state });
            resetScroll();
            return true;
          }
        }
        if (!close || !areas.version.snapshot.seen_before) return false;
        const next = await locateNearby(at);
        if (!next || before !== turn || fire) return true;
        clearNearby();
        clearPark();
        nearby = next;
        place = group = spot = month = askedMonth = undefined;
        time = times[0];
        land = "tree";
        panel.show(filters = noFilters());
        render(true);
        fitNearby(next.at);
        return true;
      },
      alert: order => { if (!fire) void chooseAlert(alerts[order]); },
      place: (state, district) => { if (!fire) void chooseAt(state, district).catch(() => failed(true)); },
      moved: byHand => {
        if (byHand) ownMove = false;
        void drawPoints();
        // The key names the width of the areas, which changes with the zoom.
        if (cellView && !cellView.startsWith(`${cellLevel()} `)) drawMarks();
        showCloser();
        // Far out the map has no tree cover, and the key follows.
        if (keyTrees !== treeCoverShown()) drawMarks();
        if (!ownMove) address(false);
        ownMove = false;
      },
      hover,
      trouble: () => trouble("map", () => canvas?.redraw()),
    });
    canvas = made;
    enlarge();
    stage.dataset.ready = "";
    settle();
    if (labels) made.setLabels(labels);
    if (ringAt) drawNearbyRing(ringAt);
    onTheme(() => { made.setTheme(); parkOutline?.theme(); ring?.(ringAt); });
    if (satelliteEnabled) {
      const control = part("satellite");
      const [{ bindSatellite, readBackground: pictureFor }, { addProtocol }] = await Promise.all([import("../../../../../packages/satellite-pictures/satellite-map"), import("maplibre-gl")]);
      const picture = bindSatellite(made.map, control, { below: "alert-area", detailed: detailedKey, protocol: sharpEnabled ? addProtocol : undefined, changed: shown => {
        made.setSatellite(Boolean(shown));
        pictureShown = Boolean(shown);
        drawMarks();
        // The picture from NASA lies below the sharp one and shows until each part has come.
        part("credit").textContent = shown?.product === "Esri" ? `Boundaries: Survey of India · ${detailedPictureSource}`
          : (shown ? root.dataset.satelliteCredit! : root.dataset.credit!) + (shown?.product === "S2" ? ` · ${sharpPictureSource(shown.date)}` : "");
      } });
      let backgroundShown: string | undefined;
      showBackground = () => {
        const archived = (month || parkWindow) && !fire;
        const wanted = archived ? "" : background;
        if (wanted === backgroundShown) return;
        backgroundShown = wanted;
        made.setClosest(archived ? undefined : closest());
        picture.set(pictureFor(wanted, detailedKey));
      };
      showBackground();
      control.addEventListener("change", event => {
        const { value } = event.target as HTMLInputElement;
        background = value === "map" ? "" : value;
        if (fire) fire.overviewChanged = true;
        address(false);
        showBackground();
        if (value === "satellite") countAction("Latest picture on");
        if (value === "detailed") countAction("Detailed picture on");
      });
      addEventListener("popstate", showBackground);
    }
  }

  let starting: Promise<void> | undefined;
  function openMap() {
    if (canvas) return;
    part("no-map").hidden = true;
    noMap = false;
    starting ??= startCanvas().catch(() => {
      part("no-map").hidden = false;
      noMap = true;
      drawMarks();
    }).finally(() => { starting = undefined; });
  }

  function readNames() {
    names = indiaMap().then(async files => {
      const response = await patientFetch(files.labels);
      if (!response.ok) throw new Error("Names unavailable");
      const list = await response.json() as Labels;
      // Larger states keep their names when there is no room for all of them.
      const size = new Map(areas.index.states.map(({ lgd_code, map_bounds: [w, s, e, n] = [0, 0, 0, 0] }) => [lgd_code, (e - w) * (n - s)]));
      // A territory in scattered parts has wide bounds and few districts.
      for (const [code, area] of size) if (list.districts.filter(([, , , , state]) => String(state) === code).length < 6) size.set(code, area / 100);
      list.states.sort((a, b) => (size.get(String(b[0])) ?? 0) - (size.get(String(a[0])) ?? 0));
      return list;
    });
    return names.then(list => { labels = list; canvas?.setLabels(list); loaded("names"); }, () => trouble("names", async () => {
      if (!canvas) return load();
      await readNames();
      // The forecast of a district reads its position from the names.
      if (labels) render(false, alert);
    }));
  }

  async function readCounts(from: Areas) {
    const counts = await from.version.stateDirectory<StateCounts>();
    if (!counts || counts.schema_version !== 1) throw new Error("Invalid state directory");
    return counts;
  }
  const members = (found: readonly FireGroup[]) => new Map(found.flatMap(item => item.members.map(id => [id, item])));
  function useMonths(past: Months | null) {
    months = past;
    if (!park) monthPick.fill(months);
    if (!months?.has(month ?? "")) month = undefined;
  }
  function useAlerts(official: OfficialAlert[] | undefined) {
    alertsAvailable = !!official && !!areas.version.snapshot.official_alerts;
    alerts = official ?? [];
    alertsDrawn = "";
  }
  function use(next: Areas, counts: StateCounts | undefined, found: FireGroup[] | undefined, official: OfficialAlert[] | undefined, past: Months | null, seen?: ReadonlyMap<string, Seen>) {
    groupsAvailable = !!found;
    areas = next;
    useAlerts(official);
    useMonths(past);
    states = counts;
    groups = found ?? [];
    groupOf = members(groups);
    daySeen = seen;
    dayFailed = false;
    dayAsked = undefined;
    cutoff = Date.parse(next.version.snapshot.map_as_of);
    pointView = "";
    loadedAt = Date.now();
    panel.fill(groups);
    sheets.info(areas);
  }
  function showAge() {
    const delay = part("delay");
    delay.hidden = !older && Date.now() - cutoff <= 2 * 3_600_000;
    if (!delay.hidden) {
      const words = `${older ? lookingWords : "Map update delayed."} This is ${ago(areas.index.as_of).replace(" ago", " old")}.`;
      if (delay.textContent !== words) delay.textContent = words;
    }
  }
  setInterval(() => {
    if (!areas || document.hidden) return;
    showAge();
    if (alert && !inForce(alert)) render();
    else if (!group && !alert && alertsAvailable) sheets.official(alerts, place);
    if (canvas && alertsShown().map(item => item.id).join() !== alertsDrawn) drawMarks();
  }, 60_000);

  /** Swap in newer data and keep the view. Nothing changes until all of it has loaded. */
  async function refresh() {
    if (!areas) return load();
    const publisher = openPublication(endpoint, location.href);
    const latest = await publisher.latest(true);
    if (latest.version !== areas.version.snapshot.version) await swap(await openAreas(publisher.version(latest)));
    else {
      older = false;
      if (group) showGroup();
    }
    loadedAt = Date.now();
    showAge();
  }
  async function swap(next: Areas) {
    // The numbers stay until the new ones are here.
    const summary = place ? next.summary(place) : next.india();
    const [counts, found, official, past] = await Promise.all([readCounts(next), next.version.fireGroups("groups"),
      next.version.officialAlerts("alerts").catch(() => undefined), openMonths(next.version), summary.catch(() => undefined)]);
    const seen = asksDay() ? await daySeenFrom(next, members(found)) : undefined;
    const chosen = group, open = alert?.id;
    older = false;
    use(next, counts, found, official, past, seen);
    if (nearby) {
      const selected = nearby;
      clearNearby();
      if (next.version.snapshot.seen_before) nearby = selected;
      else place = selected.district;
    }
    if (park || parkAsked) {
      const window = parkWindow;
      await readPark(parkAsked);
      await archiveForPark(window);
    }
    panel.show(filters);
    group = chosen && (groupOf.get(chosen.id) ?? found.find(item => item.members.some(id => chosen.members.includes(id))));
    noTrouble();
    render(false, alerts.find(item => item.id === open && inForce(item)));
    showAge();
  }

  /** The marks come first. A file that is much slower than they are joins the map later. */
  const inTime = <T>(file: Promise<T>) => Promise.race([file.catch(() => undefined), pause(1_000)]) as Promise<T | undefined>;

  async function load() {
    failed(false);
    noTrouble();
    if (!areas && !fire) {
      part("start").hidden = false;
      if (largeMode()) part("loading").textContent = "Loading fires…";
    }
    const done = sayWhenSlow(part("loading"));
    openMap();
    try {
      const { areas: next, files: found, newest } = await openPage(endpoint, "map", (version, opened) => {
        if (!largeMode() && !location.hash.includes("place=") && !new URLSearchParams(location.search).has("park")) void opened.then(({ india }) => india()).catch(() => { /* Read again below. */ });
        const named = new URLSearchParams(location.search), slug = named.get("park"), point = named.get("at");
        if (slug) void parkAhead(version, slug).catch(() => { /* Read again below. */ });
        else if (point && !named.has("fire")) void nearbyAhead(version, point).catch(() => { /* Read again with the panel. */ });
        for (const file of [version.officialAlerts("alerts"), version.stateDirectory(), openMonths(version), preparePlaceLinks()]) file?.catch(() => { /* Read again below. */ });
        return version.fireGroups("groups");
      }, false);
      const missing = () => { trouble("files", load); };
      if (!found) missing();
      const reading = next.version.officialAlerts("alerts"), past = openMonths(next.version);
      // What the address names is worth the wait.
      const query = new URLSearchParams(location.search), wait = <T>(file: Promise<T>, named: boolean) => named ? file.catch(() => undefined) : inTime(file);
      const [counts, official, archive] = await Promise.all([inTime(readCounts(next)), wait(reading, query.has("alert")),
        wait(past, isMonth(query.get("window")) || query.has("park") && query.has("window")), inTime(preparePlaceLinks())]);
      older = Boolean(newest);
      use(next, counts, found, official, archive ?? null);
      showAge();
      if (!names) void readNames();
      const { open } = await readAddress();
      addressRead = true;
      part("start").hidden = true;
      render(false, open);
      settle();
      void reading.then(late => {
        if (official || areas !== next) return;
        useAlerts(late);
        if (group) drawMarks(); else render(false, alert);
      }, missing);
      void past.then(late => {
        if (areas !== next || months) return;
        useMonths(late);
        if (seasonHeat() || parkWindow) drawMarks();
      }, missing);
      if (!counts) void readCounts(next).then(late => { if (areas === next) states ??= late; }, () => { /* The list of states asks again. */ });
      void newest?.then(async ({ areas: newer }) => {
        if (areas !== next) return;
        if (newer.version.snapshot.version !== next.version.snapshot.version) return swap(newer);
        older = false;
        showAge();
      }).catch(() => { /* The page looks again when the reader comes back to it. */ });
    } catch {
      failed(true);
    } finally {
      done();
    }
  }

  const showTime = choice(part("times"), key => {
    closeSpot();
    parkWindow = month = askedMonth = largeYear = undefined;
    time = times.find(item => item.key === key)!;
    if (time.key === "season" && land === "other") land = "tree";
    setParkMonths();
    render(true);
  });
  const mode = part("mode");
  const showMode = mode && choice(mode, value => setFilters({ ...filters, large: value === "large" }));
  part("find-fire")?.querySelector("input")?.addEventListener("input", event => {
    find = (event.target as HTMLInputElement).value.trim().toUpperCase().slice(0, 64);
    render();
  });

  function setLand(next: "tree" | "other") {
    land = next;
    if (land === "other" && time.key === "season") { time = times[1]; showTime(time.key); }
    group = undefined;
    render(true);
  }
  part("swap").addEventListener("click", () => {
    setLand(land === "tree" ? "other" : "tree");
    part("name").focus({ preventScroll: true });
  });
  part("another").addEventListener("click", () => {
    part("times").querySelector<HTMLButtonElement>(`[value="${time.key === "7d" ? "24h" : "7d"}"]`)!.click();
    part("name").focus();
  });
  part("back").addEventListener("click", () => void choosePlace(park ? parkParent(park) : place && isDistrict(place) ? stateOf(place) : undefined, true));
  part("group-back").addEventListener("click", () => {
    group = undefined;
    render(true);
    if (canvas && canvas.map.getZoom() >= closeZoom) fitPlace();
    part("name").focus({ preventScroll: true });
  });
  part("spot-back").addEventListener("click", () => {
    closeSpot();
    render();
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
    countAction("Near me used");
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
      herePlace = placeKey(next);
      canvas!.setHere(found.spot);
      await choosePlace(next, true);
    } catch (error) {
      nearProblem.textContent = error instanceof Error ? error.message : String(error);
      nearProblem.hidden = false;
    } finally {
      nearButton.disabled = false;
    }
  });
  for (const name of ["retry", "start-again"]) part(name).addEventListener("click", () => {
    void failures.get("map")?.();
    void load();
  });
  function setFilters(next: Filters) {
    if (park) { panel.show(filters); return; }
    if (fire) fire.overviewChanged = true;
    if (filters.large !== next.large) {
      largeYear = undefined;
      offerWeek("", Boolean(canvas));
    }
    filters = next;
    land = largeMode() ? "tree" : land;
    if (extra().length && !filtering() && !month) {
      land = "tree";
      if (time.key === "season") { time = times[1]; showTime(time.key); }
    }
    group = undefined;
    panel.show(next);
    render(!fire);
  }
  const noFilters = () => readFilters(new URLSearchParams());
  part("clear").addEventListener("click", () => { setFilters(noFilters()); part("name").focus({ preventScroll: true }); });
  part("clear-all").addEventListener("click", () => {
    filters = noFilters();
    largeYear = undefined;
    find = "";
    const findInput = part("find-fire")?.querySelector("input");
    if (findInput) findInput.value = "";
    panel.show(filters);
    void choosePlace(undefined);
  });
  /** Rem sizes grow on a TV, and the names and marks on the map grow with them. */
  function enlarge() {
    canvas?.setScale(tv.on() ? parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 : 1);
    if (month) canvas?.redraw();
  }
  const tourChoice = part<HTMLSelectElement>("tv-tour");
  function topStates() {
    if (largeMode()) return large?.topStates() ?? [];
    if (month) return (monthNumbers?.summary.states ?? []).filter(([, count]) => count).sort((a, b) => b[1] - a[1]).slice(0, 5)
      .flatMap(([code]) => areas.index.states.find(item => item.lgd_code === code) ?? []);
    if (!states) return [];
    const column = states.periods.indexOf(time.period) + 1;
    const found = Map.groupBy(possibleFires(matching()), item => item.state_lgd_code);
    return states.rows.map(([item, ...values]) => ({ item, count: filtering() ? found.get(item.lgd_code)?.length ?? 0 : values[column - 1] }))
      .filter(({ count }) => count > 0).sort((a, b) => b.count - a.count).slice(0, 5).map(({ item }) => item);
  }
  async function moveOn() {
    if (!areas || waiting()) return;
    const chosen = tour === "top" ? topStates() : await collect(tour.split(","), code => placeByCode(areas, code));
    const stops = [undefined, ...chosen.filter(item => item !== undefined)];
    // A place that is not in the list leads back to India.
    place = stops[(stops.findIndex(item => (item && placeKey(item)) === (place && placeKey(place))) + 1) % stops.length];
    group = undefined;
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
  /** My places go into the address as keys, so a link carries them to the TV. */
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
  part("tv-open").addEventListener("click", () => {
    showTour(); tv.set(true); tv.fill(); part("tv-exit").focus({ preventScroll: true });
    countAction("TV view opened");
  });
  part("tv-exit").addEventListener("click", () => { tv.set(false); part("tv-open").focus({ preventScroll: true }); });
  document.addEventListener("visibilitychange", () => {
    // A tab left open shows newer data when the person comes back to it.
    if (!document.hidden && !tv.on() && areas && Date.now() - loadedAt > 15 * 60_000) void refresh().catch(() => {});
  });
  part("expand").onclick = () => {
    const expanded = stage.toggleAttribute("data-expanded");
    part("expand").setAttribute("aria-pressed", String(expanded));
    canvas?.map.resize();
    if (fire?.bounds) fitOpenFire(fire.bounds, true);
    else if (!fire && !group && !alert && !startingView()) fitPlace(true);
  };
  const layers = part("layers");
  const closeLayers = popup(layers, part("layers-button"), phone);
  const closeFilters = popup(part("filters"), part("filters-button"), phone);
  part("filters-done").addEventListener("click", () => closeFilters(true));
  part("layers-done").addEventListener("click", () => closeLayers(true));
  part("layers-button").addEventListener("click", () => closeFilters());
  part("filters-button").addEventListener("click", () => closeLayers());
  layers.addEventListener("change", () => {
    if (fire) fire.overviewChanged = true;
    canvas?.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
    if (group || alert && layer("alerts").checked) drawMarks(); else render();
    address(false);
    remember();
  });
  function labelHome() {
    const label = fire ? "Show the whole fire" : alert ? "Show the whole alert area"
      : group ? "Show all of this heat" : nearby ? "Show the 5 km area" : `Show all of ${park?.name ?? (place ? displayPlace(place.name) : "India")}`;
    const home = root.querySelector("[data-zoom=home]")!;
    home.setAttribute("aria-label", label);
    home.setAttribute("title", label);
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-zoom]")) button.addEventListener("click", () => {
    if (button.dataset.zoom !== "home") { canvas?.zoom(button.dataset.zoom === "in" ? 1 : -1); return; }
    if (fire?.bounds) fitOpenFire(fire.bounds);
    else if (fire?.seed?.point) fitFire(fire.seed.point);
    else if (alert) void fitAlert(alert);
    else if (group) { ownMove = true; canvas?.fit(groupBounds(group)); }
    else if (nearby) fitNearby(nearby.at);
    else fitPlace();
  });
  const onHistory = async () => {
    const id = fireId();
    const prior = fire;
    const back = returns.get(history.state?.fireReturn);
    const camera = history.state?.camera as Camera | undefined;
    if (id !== undefined) {
      showFire(id, undefined, back?.focus instanceof HTMLAnchorElement ? back.focus.href : undefined);
      if (camera) canvas?.jump(camera);
      if (prior && back?.focus instanceof HTMLElement && back.focus.isConnected) back.focus.focus();
      return;
    }
    leaveFire();
    if (prior && !prior.overviewChanged && back?.view && back.url === location.href) {
      back.view.hidden = false;
      const name = back.view.querySelector("[data-panel-title]");
      if (name) document.title = `${name.textContent} | Open FIMRA`;
      showBackground();
      drawParkOutline();
      drawMarks();
      failed(false);
    } else if (areas) {
      const { open, view } = await readAddress();
      if (fire) return;
      canvas?.setLayers({ trees: layer("trees").checked, districts: layer("districts").checked });
      render(false, open);
      if (!camera) {
        if (group) canvas?.fit(groupBounds(group));
        else if (nearby) fitNearby(nearby.at);
        else if (open) await fitAlert(open);
        else if (view) canvas?.jump(view);
        else fitPlace();
      }
    } else if (prior) {
      part("start").hidden = false;
    }
    if (camera) canvas?.jump(camera);
    if (prior) requestAnimationFrame(() => {
      if (fire || returns.get(history.state?.fireReturn) !== back) return;
      if (back) {
        const panel = part("panel");
        panel.scrollTop = back.top;
        panel.parentElement!.scrollTop = back.sideTop;
      }
      if (back?.focus?.isConnected && back.focus.getClientRects().length) {
        back.focus.focus({ preventScroll: !phone.matches });
      } else (overview.find(view => !view.hidden)?.querySelector<HTMLElement>("[data-panel-title]") ?? part("no-map").querySelector("button"))?.focus({ preventScroll: !phone.matches });
    });
  };
  if (fireTemplate) {
    phone.addEventListener("change", () => { if (fire) dockFireKey(); });
    part("panel").addEventListener("click", openFireLink);
    const id = fireId();
    if (id !== undefined) showFire(id);
  }
  addEventListener("popstate", () => void onHistory().catch(() => failed(true)));
  void load();
}
