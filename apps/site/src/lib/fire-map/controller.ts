import { setStatusTone, svgIcon } from "../../components/ui/icons";
import { sourceLabels, symbolPaths, type Confidence, type MapTheme } from "../map-symbols";
import { snapshotLabel, timeLabel } from "../timestamps";
import { pageHref } from "../pages";
import { placeHref, preparePlaceLinks, words, type Place } from "../portal/areas";
import { gibs, gibsAcknowledgement, sentinel, sentinelObservationCredit, terrainCredit, terrainLicence, terrainNotice } from "../credits";
import type { Cartography } from "./cartography";
import { ageIndex, cameraBounds, layers, maxZoom, nationalBounds, nationalPadding, placePadding, pointCell, pointZoom,
  type Camera, type Cell, type Layer } from "./map-view";
import { resolveMapBounds } from "./map-links";
import { ageBuckets, confidenceClass, hour, initialLayers, openPublication, publicSources,
  type Freshness, type HotspotFeature, type PublishedVersion, type Source } from "./publication";
import { feedIcon, feedLabels, feedState, newestObservation } from "./feed-status";
import { outlookEnabled, recurrenceEnabled, satelliteEnabled } from "./config";
import type { bindOutlook } from "./outlook-map";
import type { bindRecurrence } from "./recurrence-map";
import type { bindSatellite } from "./satellite-map";

const number = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 });
const countFormat = new Intl.NumberFormat("en-IN");
const clock = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", timeStyle: "short", hourCycle: "h23" });
const places = new Intl.Collator("en-IN");
const sourceName = (source: Source) => sourceLabels[publicSources[source]] ?? source;
const shortSource: Record<Source, string> = { firms: "NASA FIRMS", noaa_nodd: "NOAA VIIRS", cdse: "Sentinel-3", lsasaf: "EUMETSAT" };
const oldestHours = [6, 24, 72, 168];
const maxRows = 60;
const publicationStaleAfter = 2 * hour;
const confidenceLabels = { low: "Low", nominal: "Nominal", high: "High", unknown: "Unreported" };
type Sort = "newest" | "hottest" | "district";

function confidenceLabel(value?: string, numeric = false) {
  if (!value?.trim() || !/^(h(igh)?|n(ominal)?|medium|l(ow)?|\d+(\.\d+)?)$/i.test(value.trim())) return "Unreported";
  const label = confidenceLabels[confidenceClass(value)];
  const score = Number(value);
  return numeric && Number.isFinite(score) && score >= 0 && score <= 100 ? `${label} (${number.format(score)} of 100)` : label;
}

function power(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return -1;
  const mw = Number(value);
  return Number.isFinite(mw) && mw >= 0 ? mw : -1;
}

function placeRefs(point: HotspotFeature["properties"]) {
  const { state, district, state_lgd_code: stateCode, district_lgd_code: districtCode } = point;
  if (!state || !stateCode || !/^\d+$/.test(stateCode)) return {};
  const stateSlug = `${words(state).join("-") || "state"}-${stateCode}`;
  const statePlace: Place = { name: state, slug: stateSlug, lgd_code: stateCode, url: `/places/${stateSlug}` };
  if (!district || !districtCode || !/^\d+$/.test(districtCode)) return { state: statePlace };
  const slug = `${words(district).join("-") || "district"}-${districtCode}`;
  return { state: statePlace, district: { name: district, slug, lgd_code: districtCode, url: `${statePlace.url}/${slug}` } };
}

function placeLink(place: Place, title: string, link = element("a")) {
  link.textContent = title;
  link.href = placeHref(place);
  void preparePlaceLinks().then(() => { link.href = placeHref(place); });
  return link;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function time(iso: string) {
  const timestamp = element("time", snapshotLabel(iso));
  timestamp.dateTime = iso;
  return timestamp;
}

function elapsed(iso: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} d ${Math.floor(minutes / 60) % 24} h ago`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`;
  return `${minutes} min ago`;
}

function external(href: string, label: string) {
  const link = element("a", label);
  try {
    const url = new URL(href);
    if (url.protocol === "https:" || url.protocol === "http:") link.href = url.href;
  } catch {
    // An invalid URL leaves the dataset credit as plain text.
  }
  return link;
}

function readState(params: URLSearchParams) {
  const hours = ["7d", "168"].includes(params.get("window") ?? "") ? 168 : 24;
  const age = Number(params.get("age"));
  const source = params.get("source") as Source;
  const confidence = params.get("confidence") as Confidence;
  const camera = (params.get("view") ?? "").split(",").map(Number);
  const layerParams = params.get("layers");
  const id = params.get("hotspot");
  return {
    hours,
    hexagons: params.get("hexagons") === "all" ? "all" : "tree",
    age: oldestHours.includes(age) && age <= hours ? age : hours,
    source: Object.hasOwn(publicSources, source) ? source : "" as const,
    confidence: ["high", "nominal", "low"].includes(confidence) ? confidence : "" as const,
    camera: camera.length === 3 && camera.every(Number.isFinite) && camera[0] >= cameraBounds[0][0] && camera[0] <= cameraBounds[1][0] &&
      camera[1] >= cameraBounds[0][1] && camera[1] <= cameraBounds[1][1] && camera[2] >= 2 && camera[2] <= 15
      ? { lng: camera[0], lat: camera[1], zoom: Math.min(camera[2], maxZoom) } : null,
    layers: new Set<Layer>(layerParams === null ? layers : layers.filter(layer => layerParams.split(",").includes(layer))),
    id: id && /^\d+$/.test(id) ? id : "",
  };
}

function cameraFrom(cartography: Cartography): Camera {
  const { lng, lat } = cartography.map.getCenter();
  return { lng, lat, zoom: cartography.map.getZoom() };
}

function hotspotSymbol(point: HotspotFeature, cutoff: number) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.setAttribute("aria-hidden", "true");
  const p = point.properties;
  for (const { d, fill, stroke, width, dash } of symbolPaths({
    kind: "hotspot", source: publicSources[p.source], confidence: confidenceClass(p.confidence),
    age: ageIndex(p.observed_at, cutoff),
  })) {
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", fill ?? "none");
    if (stroke) path.setAttribute("stroke", stroke);
    if (width) path.setAttribute("stroke-width", String(width));
    if (dash) path.setAttribute("stroke-dasharray", dash.join(" "));
    svg.append(path);
  }
  return svg;
}

export function startFireMap(root: HTMLElement) {
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const form = find<HTMLFormElement>("[data-map-filters]");
  const sheet = find("[data-sheet]");
  const list = find<HTMLOListElement>("[data-map-results]");
  const inspector = find("[data-map-detail]");
  const detailContent = find("[data-detail-content]");
  const ageInput = find<HTMLInputElement>("[name=age]");
  const sourceInput = find<HTMLSelectElement>("[name=source]");
  const confidenceInput = find<HTMLSelectElement>("[name=confidence]");
  const more = find<HTMLButtonElement>("[data-more-results]");
  const loadLayers = find<HTMLButtonElement>("[data-load-layers]");
  const phone = matchMedia("(width < 768px)");
  const stage = find(".map-stage");
  const shimmer = find("[data-map-shimmer]");
  const resultsSheet = find("[data-results-sheet]");
  const tools = find("[data-map-tools]");
  const summary = find<HTMLDetailsElement>("[data-region-summary]");
  const panels = {
    layers: { button: find<HTMLButtonElement>('[data-panel="layers"]'), panel: find("#fire-map-layers") },
    filters: { button: find<HTMLButtonElement>('[data-panel="filters"]'), panel: find("#fire-map-filters") },
  };
  const states = Array.from(root.querySelectorAll<HTMLElement>("[data-map-state]"));
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const theme = (): MapTheme => (document.documentElement.dataset.theme ?? (dark.matches ? "dark" : "light")) === "dark" ? "dark" : "light";
  const recurrenceToggle = recurrenceEnabled ? root.querySelector<HTMLInputElement>("[data-recurrence-toggle]") : null;
  const outlookToggle = outlookEnabled ? root.querySelector<HTMLInputElement>("[data-outlook-toggle]") : null;
  const satelliteControl = satelliteEnabled ? root.querySelector<HTMLElement>("[data-satellite]") : null;
  let satelliteOn = false;
  let satellite: ReturnType<typeof bindSatellite> | undefined;
  let outlook: Promise<ReturnType<typeof bindOutlook>> | undefined;
  let recurrence: Promise<ReturnType<typeof bindRecurrence>> | undefined;
  let state = readState(new URLSearchParams(location.search));
  let version: PublishedVersion | undefined;
  let cartography: Cartography | undefined;
  let startingCartography = false;
  const mapModule = import("./cartography").catch(() => null);
  let mapReady = false;
  let forceLoad = false;
  let sort: Sort = "newest";
  let attempt = 0;
  let update = 0;
  let detailUpdate = 0;
  let limit = maxRows;
  let activePoints: HotspotFeature[] = [];
  let visiblePoints: HotspotFeature[] = [];
  let listMessage: string | undefined;
  let legacyRecords = new Map<string, { satellite?: string; frp_mw?: string }>();
  let selected: HotspotFeature | undefined;
  let detailId = "";
  let loading = false;
  let settingView = false;
  let framedBounds: Awaited<ReturnType<typeof resolveMapBounds>>;
  let fitPhoneBounds = !state.camera;
  let followSelection = false;
  const bottomPadding = () => Math.round(resultsSheet.getBoundingClientRect().height);
  const fitPadding = () => framedBounds ? placePadding(bottomPadding()) : nationalPadding(bottomPadding());

  function centerSelected(zoom: number) {
    if (!cartography || !selected) return;
    const { map } = cartography;
    const area = stage.getBoundingClientRect();
    const sheetTop = inspector.hidden ? area.bottom : inspector.getBoundingClientRect().top;
    // Move the point into the unobstructed midpoint without retaining camera padding.
    map.easeTo({ center: selected.geometry.coordinates as [number, number], zoom, duration: 0,
      offset: [0, phone.matches ? (sheetTop - area.bottom) / 2 : 0] });
  }

  const sheetResize = new ResizeObserver(() => {
    if (!phone.matches || !mapReady || settingView) return;
    const map = cartography!.map;
    if (followSelection && !inspector.hidden && !stage.hasAttribute("data-phone-panel")) {
      settingView = true;
      centerSelected(map.getZoom());
      settingView = false;
      state.camera = cameraFrom(cartography!);
      writeState(false);
    } else if (fitPhoneBounds && !resultsSheet.hidden) {
      settingView = true;
      map.fitBounds(framedBounds ?? nationalBounds, { padding: fitPadding(), duration: 0 });
      settingView = false;
      void refresh();
    }
  });
  sheetResize.observe(resultsSheet);
  sheetResize.observe(inspector);

  async function syncOutlook() {
    if (!outlookToggle || !mapReady || !version) return;
    if (outlookToggle.checked) {
      outlook ??= import("./outlook-map").then(({ bindOutlook }) => bindOutlook(root, cartography!.map, outlookToggle));
    }
    if (outlook) {
      const current = version;
      try {
        const layer = await outlook;
        if (current === version) await layer.sync(current);
      } catch {
        outlook = undefined;
        find("[data-outlook-panel]").hidden = !outlookToggle.checked;
        find("[data-outlook-status]").textContent = "Outlook unavailable";
      }
    }
  }

  async function syncRecurrence() {
    if (!recurrenceToggle || !mapReady || !version) return;
    if (recurrenceToggle.checked) {
      recurrence ??= import("./recurrence-map").then(({ bindRecurrence }) =>
        bindRecurrence(root, cartography!.map, recurrenceToggle, theme));
    }
    if (recurrence) {
      try { await (await recurrence).sync(version); }
      catch { renderStatus("Detection recurrence data is unavailable."); recurrence = undefined; }
    }
  }

  const readSatellite = () => { satelliteOn = new URLSearchParams(location.search).get("background") === "satellite"; };
  async function startSatellite() {
    if (!satelliteControl) return;
    readSatellite();
    try {
      const { bindSatellite } = await import("./satellite-map");
      satellite = bindSatellite(cartography!.map, satelliteControl);
      satellite.set(satelliteOn ? "latest" : "map");
    } catch {
      renderStatus("Satellite pictures are unavailable.");
    }
  }

  function status(name: string, visible: boolean, text?: string) {
    const notice = states.find(node => node.dataset.mapState === name)!;
    notice.hidden = !visible;
    if (text) notice.querySelector("p > span")!.textContent = text;
    if (name === "loading") shimmer.hidden = !visible && !startingCartography;
  }

  function renderStatus(text: string) {
    const message = find("[data-map-render-status]");
    message.textContent = text;
    message.hidden = !text;
  }

  function syncControls() {
    find<HTMLInputElement>(`[name=window][value="${state.hours}"]`).checked = true;
    find<HTMLInputElement>(`[name=hexagons][value="${state.hexagons}"]`).checked = true;
    ageInput.max = String(oldestHours.indexOf(state.hours));
    ageInput.value = String(oldestHours.indexOf(state.age));
    ageInput.setAttribute("aria-valuetext", `${state.age} hours`);
    find<HTMLOutputElement>("[data-map-age]").value = windowLabel();
    sourceInput.value = state.source;
    confidenceInput.value = state.confidence;
    find("[data-filter-summary]").textContent =
      ` · ${state.source ? shortSource[state.source] : "all sources"}, ${state.confidence ? confidenceLabels[state.confidence] : "all confidence"}`;
    for (const layer of layers) find<HTMLInputElement>(`[name=layer][value=${layer}]`).checked = state.layers.has(layer);
  }

  function windowLabel() {
    return state.age > 24 ? `${state.age / 24} days` : `${state.age} hours`;
  }

  function writeState(push: boolean) {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      window: state.hours === 168 ? "7d" : "",
      hexagons: state.hexagons === "all" ? "all" : "",
      age: state.age === state.hours ? "" : String(state.age),
      source: state.source,
      confidence: state.confidence,
      layers: layers.every(layer => state.layers.has(layer)) ? null : Array.from(state.layers).join(","),
      ...(outlookToggle ? { outlook: outlookToggle.checked ? "1" : "" } : {}),
      ...(recurrenceToggle ? { recurrence: recurrenceToggle.checked ? "1" : "" } : {}),
      ...(satelliteControl ? { background: satelliteOn ? "satellite" : "" } : {}),
      hotspot: state.id,
      view: state.camera ? `${state.camera.lng.toFixed(4)},${state.camera.lat.toFixed(4)},${state.camera.zoom.toFixed(2)}` : "",
    })) {
      if (value || key === "layers" && value === "") url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
  }

  function metadata(freshness: Freshness | undefined, stale: boolean) {
    const strip = find("[data-map-feeds]");
    strip.replaceChildren();
    let delayed = false;
    let current = 0;
    for (const source of Object.keys(publicSources) as Source[]) {
      const rows = freshness?.feeds.filter(row => row.source === source) ?? [];
      const state = freshness ? feedState(rows, freshness.enabled_sources?.[source]) : "unavailable";
      delayed ||= state === "delayed";
      if (state === "current") current++;
      const newest = newestObservation(rows);
      const item = element("li");
      item.dataset.status = state;
      const icon = svgIcon(feedIcon(state));
      item.append(icon, element("strong", shortSource[source]), element("span", feedLabels[state]));
      if (newest && state !== "disabled") {
        const timestamp = time(newest);
        timestamp.title = timestamp.textContent ?? "";
        timestamp.textContent = elapsed(newest);
        item.append(timestamp);
      }
      strip.append(item);
    }
    find("[data-feed-loading]").hidden = true;
    const pill = find(".status-pill");
    setStatusTone(pill, delayed || stale ? "warn" : current ? "ok" : "neutral");
    pill.querySelector("[data-feed-label]")!.textContent = delayed ? "Feeds delayed" : stale ? "Update delayed" :
      freshness ? `${current} feed${current === 1 ? "" : "s"} current` : "Feed status unavailable";
    const newest = newestObservation(freshness?.feeds ?? []);
    const feedNewest = find("[data-feed-newest]");
    feedNewest.hidden = !newest;
    if (newest) {
      const source = freshness?.feeds.find(feed => feed.newest_observation_at === newest)?.source;
      const timestamp = time(newest);
      timestamp.title = timestamp.textContent!;
      timestamp.textContent = elapsed(newest);
      feedNewest.replaceChildren(`Newest observation${source ? " · " + shortSource[source] : ""} · `, timestamp);
    }
    return delayed;
  }

  function listRows() {
    const groups = new Map<string, HotspotFeature[]>();
    const heat = (p: HotspotFeature) => power(p.properties.frp_mw ?? legacyRecords.get(p.properties.hotspot_id)?.frp_mw);
    for (const point of visiblePoints) {
      const p = point.properties;
      const satellite = p.satellite || legacyRecords.get(p.hotspot_id)?.satellite;
      // Equal timestamps only identify a pass when the source and platform agree.
      const key = satellite && p.district_lgd_code
        ? [p.state_lgd_code, p.district_lgd_code, p.source, satellite, p.observed_at].join("|") : p.hotspot_id;
      const group = groups.get(key);
      if (group) group.push(point);
      else groups.set(key, [point]);
    }
    return Array.from(groups.values(), group => {
      const hottest = group.reduce((best, point) => heat(point) > heat(best) ? point : best);
      const point = group.find(point => point.properties.hotspot_id === state.id) ?? hottest;
      return { point, count: group.length, heat: heat(point), maxHeat: heat(hottest) };
    }).sort((a, b) => {
      const p = a.point.properties;
      const q = b.point.properties;
      const byTime = Date.parse(q.observed_at) - Date.parse(p.observed_at);
      if (sort === "hottest") return b.maxHeat - a.maxHeat || byTime;
      if (sort === "district") return Number(!p.district) - Number(!q.district) ||
        places.compare(p.district ?? "", q.district ?? "") || places.compare(p.state ?? "", q.state ?? "") || byTime;
      return byTime;
    });
  }

  function updateList() {
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement.dataset.hotspot : undefined;
    const cutoff = Date.parse(version!.snapshot.map_as_of);
    const count = visiblePoints.length;
    const scope = `tree-cover hotspot${count === 1 ? "" : "s"} in view`;
    const countLabel = countFormat.format(count);
    find("[data-list-count]").textContent = listMessage ? "Hotspot list" : countLabel;
    find("[data-list-scope]").textContent = listMessage ? "" : scope;
    const source = state.source ? shortSource[state.source] : "all sources";
    const window = `Last ${windowLabel()} · ${source}`;
    find("[data-list-caption]").textContent = listMessage ? `${window}. ${listMessage}` :
      `${window}${state.confidence ? " · " + confidenceLabels[state.confidence] + " confidence" : ""}. ${state.hours === 168
        ? "Pan or zoom to list hotspots in another area." : "A hotspot is a satellite pixel where unusual heat was detected."}`;
    sheet.dispatchEvent(new CustomEvent("sheet-count", { detail: listMessage ? "" : `${countLabel} ${scope}` }));
    const grouped = listRows();
    const selectedIndex = grouped.findIndex(({ point }) => point.properties.hotspot_id === state.id);
    if (selectedIndex >= limit) limit = selectedIndex + 1;
    const rows = grouped.slice(0, limit).map(({ point, count, heat }) => {
      const p = point.properties;
      const row = element("li");
      const button = element("button");
      button.type = "button";
      button.dataset.hotspot = p.hotspot_id;
      button.setAttribute("aria-pressed", String(p.hotspot_id === state.id));
      const [lng, lat] = point.geometry.coordinates;
      const place = [p.district, p.state].filter(Boolean).join(", ") || `${lat.toFixed(2)}° N, ${lng.toFixed(2)}° E`;
      const text = element("span");
      const title = element("strong", place);
      if (count > 1) {
        const pass = element("span", ` · ${countFormat.format(count)} hotspots`);
        pass.className = "map-pass-count";
        pass.title = "Grouped from the same satellite pass";
        title.append(pass);
      }
      const seen = element("time", state.age > 24 ? timeLabel(p.observed_at) : `${clock.format(new Date(p.observed_at))} IST`);
      seen.dateTime = p.observed_at;
      seen.title = snapshotLabel(p.observed_at);
      const meta = element("small");
      meta.append(seen, ` · ${shortSource[p.source]} · ${confidenceLabel(p.confidence)}`);
      text.append(title, meta);
      const output = element("span", heat >= 0 ? `${number.format(heat)} MW` : "—");
      output.className = "map-heat";
      output.title = heat >= 0 ? "Heat output" : "Heat output not reported in the list";
      button.append(hotspotSymbol(point, cutoff), text, output);
      row.append(button);
      return row;
    });
    list.replaceChildren(...rows);
    if (focused) list.querySelector<HTMLButtonElement>(`button[data-hotspot="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    more.hidden = grouped.length <= limit;
    summary.hidden = !visiblePoints.some(({ properties }) => properties.state);
    if (summary.open) updateRegionSummary(summary);
  }

  function updateRegionSummary(summary: HTMLDetailsElement) {
    type Count = { name: string; count: number; place?: Place };
    const states = new Map<string, Count & { districts: Map<string, Count> }>();
    for (const { properties: p } of visiblePoints) {
      if (!p.state) continue;
      const refs = placeRefs(p);
      const key = p.state_lgd_code || p.state;
      const state = states.get(key) ?? { name: p.state, count: 0, place: refs.state, districts: new Map() };
      state.count++;
      if (p.district) {
        const key = p.district_lgd_code || p.district;
        const district = state.districts.get(key) ?? { name: p.district, count: 0, place: refs.district };
        district.count++;
        state.districts.set(key, district);
      }
      states.set(key, state);
    }
    function item({ name, count, place }: Count) {
      const label = `${name} · ${countFormat.format(count)}`;
      const row = element("li");
      row.append(place ? placeLink(place, label) : label);
      return row;
    }
    summary.querySelector("ul")!.replaceChildren(...Array.from(states.values(), state => {
      const row = item(state);
      if (state.districts.size) {
        const districts = element("ul");
        districts.append(...Array.from(state.districts.values(), item));
        row.append(districts);
      }
      return row;
    }));
  }

  async function showDetail(point?: HotspotFeature) {
    const id = point?.properties.hotspot_id ?? "";
    if (detailId === id) return;
    detailId = id;
    const token = ++detailUpdate;
    inspector.hidden = !point;
    syncPanels();
    detailContent.replaceChildren();
    if (!point || !version) return;
    const p = point.properties;
    const snapshot = version;
    const [lng, lat] = point.geometry.coordinates;
    const place = [p.district, p.state].filter(Boolean).join(", ") || "Location";
    const refs = placeRefs(p);
    const ref = refs.district ?? refs.state;
    const heading = ref ? placeLink(ref, place) : element("p", place);
    heading.className = "map-place";
    const pill = find<HTMLTemplateElement>("[data-detection-pill]").content.cloneNode(true);
    const position = element("span", `${Math.abs(lat).toFixed(4)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lng).toFixed(4)}° ${lng < 0 ? "W" : "E"}`);
    position.className = "mono";
    const fields = element("dl");
    function field(label: string, value: Node | string) {
      const definition = element("dd");
      definition.append(value);
      fields.append(element("dt", label), definition);
      return definition;
    }
    const sourceLabel = (instrument?: string) => [sourceName(p.source), instrument].filter(Boolean).join(" · ");
    field("Seen", time(p.observed_at));
    const source = field("Source", sourceLabel(p.instrument));
    const confidence = field("Confidence", confidenceLabel(p.confidence, true));
    const publishedHeat = power(p.frp_mw ?? legacyRecords.get(id)?.frp_mw);
    const heat = field("Heat output", publishedHeat >= 0 ? `${number.format(publishedHeat)} MW` : "Checking source record…");
    field("Land", `Tree cover · ${number.format(p.tree_cover_share)}% of pixel`);
    field("Position", position);
    const actions = element("div");
    actions.className = "map-detail-actions";
    function action(selector: string) {
      return find<HTMLTemplateElement>(selector).content.firstElementChild!.cloneNode(true) as HTMLAnchorElement;
    }
    if (ref) {
      const link = placeLink(ref, refs.district ? "District page" : "State page", action("[data-place-action]"));
      actions.append(link);
    }
    const sourceRecords = element("details");
    sourceRecords.className = "map-detail-sources";
    const recordSummary = element("summary", "Source records and measurements");
    const explanation = element("p", "Heat output (fire radiative power) is measured in megawatts (MW). Compare readings from the same sensor.");
    explanation.className = "map-meta";
    const recordBody = element("div", "Loading source records…");
    recordBody.setAttribute("aria-live", "polite");
    sourceRecords.append(recordSummary, recordBody);
    detailContent.append(heading, pill, fields, explanation, actions, sourceRecords);
    if (import.meta.env.PUBLIC_FIRE_DOSSIER === "1") {
      void snapshot.hotspotEvent(id).then(event => {
        if (!event || token !== detailUpdate) return;
        const link = action("[data-fire-action]");
        link.href = pageHref("dossier") + "?" + new URLSearchParams({ id: event });
        actions.append(link);
      }).catch(() => {});
    }
    try {
      const { record, linked, download } = await snapshot.detail(p);
      if (token !== detailUpdate) return;
      source.textContent = sourceLabel(record.instrument ?? p.instrument);
      confidence.textContent = confidenceLabel(record.confidence || p.confidence, true);
      if (publishedHeat < 0) {
        const mw = power(record.frp_mw);
        heat.textContent = mw >= 0 ? `${number.format(mw)} MW` : "Unreported";
        if (mw >= 0) {
          legacyRecords.set(id, { ...legacyRecords.get(id), frp_mw: record.frp_mw });
          updateList();
        }
      }
      const links = element("ul");
      for (const s of linked) {
        const item = element("li", `Record ${s.id} · ${sourceName(s.source)}`);
        item.append(element("br"), `${[s.satellite, s.product].filter(Boolean).join(" · ")} `, time(s.observed_at));
        links.append(item);
      }
      recordBody.replaceChildren(
        element("p", record.scan_m && record.track_m ?
          `Pixel footprint · ${number.format(Number(record.scan_m))} × ${number.format(Number(record.track_m))} m` : "Pixel footprint unreported."),
        links, external(download, "Download the daily records (CSV)"));
    } catch {
      if (token !== detailUpdate) return;
      if (publishedHeat < 0) heat.textContent = "Source record unavailable";
      const retry = element("button", "Retry source records");
      retry.type = "button";
      retry.className = "atlas-control";
      retry.addEventListener("click", () => {
        detailId = "";
        void showDetail(point);
        const records = inspector.querySelector<HTMLDetailsElement>(".map-detail-sources")!;
        records.open = true;
        records.querySelector("summary")?.focus();
      });
      recordBody.replaceChildren(element("p", "The source records could not be loaded."), retry);
    }
  }

  function choose(id: string, move: boolean) {
    if (!version) return;
    selected = activePoints.find(point => point.properties.hotspot_id === id);
    state.id = selected ? id : "";
    followSelection = Boolean(selected && phone.matches);
    if (selected) fitPhoneBounds = false;
    void showDetail(selected);
    if (selected && cartography && (move || followSelection)) {
      settingView = true;
      centerSelected(move ? Math.max(8, cartography.map.getZoom()) : cartography.map.getZoom());
      settingView = false;
      state.camera = cameraFrom(cartography);
    }
    writeState(true);
    if (selected) sheet.dispatchEvent(new CustomEvent("sheet-reveal"));
    if (mapReady) cartography!.setPoints(activePoints, Date.parse(version!.snapshot.map_as_of), selected);
    updateList();
    if (selected && (phone.matches || move)) find("[data-clear-selection]").focus({ preventScroll: true });
    if (move || followSelection) void refresh();
  }

  async function refresh() {
    if (!version) return;
    const token = ++update;
    const active = version;
    const snapshot = active.snapshot;
    const cutoff = Date.parse(snapshot.map_as_of);
    const budget = initialLayers(snapshot);
    const zoom = mapReady ? cartography!.map.getZoom() : state.camera?.zoom ?? 4;
    const bounds = mapReady ? cartography!.map.getBounds() : undefined;
    const wantWeek = state.hours === 168 && (zoom >= pointZoom || forceLoad || !!state.id);
    const weekBounds = bounds ? [Math.floor(bounds.getWest()), Math.floor(bounds.getSouth()),
      Math.ceil(bounds.getEast()), Math.ceil(bounds.getNorth())].join(",") : "65,4,101,40";
    const wantDay = state.hours === 24 && (budget.points || forceLoad || zoom >= pointZoom || !!state.id);
    const pointsReady = wantWeek || wantDay;
    const useListDensity = pointsReady && state.hexagons === "tree";
    const wantDensity = useListDensity ||
      (!state.confidence || state.hexagons === "all") && (budget.overview || forceLoad || zoom >= pointZoom);
    const resolution = zoom < pointZoom ? 3 : zoom < 8 ? 4 : zoom < 10 ? 5 : 6;
    const first = loading;
    if (first || (pointsReady && !activePoints.length)) status("loading", true);
    loadLayers.hidden = forceLoad || pointsReady && (wantDensity || !!state.confidence);
    loadLayers.textContent = state.hours === 168 ? "Load 7 days of tree-cover hotspots in view" : "Load the tree-cover hotspot list";
    try {
      const [points, density] = await Promise.all([
        wantWeek ? active.weekPoints(weekBounds) : wantDay ? active.dayPoints("points") : Promise.resolve([]),
        wantDensity && !useListDensity ? active.cells(resolution) : Promise.resolve([]),
      ]);
      if (token !== update || active !== version) return;
      const grouped = new Map<string, Cell>();
      for (const [id, land, source, age, count] of density) {
        if (state.hexagons === "tree" && land !== "in_tree_cover") continue;
        const ageIndex = ageBuckets.indexOf(age);
        if (ageIndex < 0 || oldestHours[ageIndex] > state.age || state.source && source !== state.source) continue;
        const cell = grouped.get(id) ?? { id, total: 0, other: 0 };
        cell.total += count;
        cell.other += count;
        grouped.set(id, cell);
      }
      activePoints = points.filter(({ properties: p }) => cutoff - Date.parse(p.observed_at) < state.age * hour &&
        (!state.source || state.source === p.source) &&
        (!state.confidence || confidenceLabel(p.confidence) === confidenceLabels[state.confidence]));
      visiblePoints = activePoints.filter(p => !bounds || bounds.contains(p.geometry.coordinates as [number, number]));
      if (sort === "hottest" && points.every(({ properties: p }) => p.frp_mw == null && !p.satellite && !p.instrument)) {
        // Older point files have no heat output. Load the relevant daily records on request.
        const days = new Set(visiblePoints.filter(({ properties: p }) => !legacyRecords.has(p.hotspot_id))
          .map(({ properties: p }) => p.observed_at.slice(0, 10)));
        const records = await Promise.allSettled([...days].map(day => active.recordsForDay(day)));
        if (token !== update || active !== version) return;
        for (const record of records) if (record.status === "fulfilled") {
          for (const [id, fields] of record.value) legacyRecords.set(id, fields);
        }
      }
      for (const point of useListDensity ? visiblePoints : activePoints) {
        const id = pointCell(point, resolution);
        if (useListDensity) {
          const cell = grouped.get(id) ?? { id, total: 0, other: 0 };
          cell.total++;
          grouped.set(id, cell);
        } else {
          const cell = grouped.get(id);
          if (cell) cell.other = Math.max(0, cell.other - 1);
        }
      }
      selected = activePoints.find(p => p.properties.hotspot_id === state.id);
      if (selected && detailId !== state.id) sheet.dispatchEvent(new CustomEvent("sheet-reveal"));
      listMessage = pointsReady ? undefined : state.hours === 168
        ? "Zoom in to list individual hotspots in this time window. The map shows counts."
        : "Load the hotspot list or zoom in to see individual hotspots.";
      updateList();
      void showDetail(selected);
      if (mapReady) {
        cartography!.setDensity(Array.from(grouped.values()));
        cartography!.setPoints(activePoints, cutoff, selected);
        cartography!.applyLayers(state.layers, wantDensity, pointsReady);
      }
      const hexagonScope = state.hexagons === "tree" ? "Tree-cover hotspots" : "All-land observations";
      find("[data-map-mode]").textContent = recurrenceToggle?.checked ? "Detection recurrence · Archive grid at zoom 5 and above" :
        state.confidence ? "Confidence filter · Tree-cover hotspots only" :
        zoom >= 7.8 && pointsReady && state.layers.has("hotspots") ? `Tree-cover points · ${hexagonScope} grouped in cells` :
        `${hexagonScope} grouped in hexagons`;
      const filtered = Boolean(state.source || state.confidence || state.age !== state.hours);
      const empty = pointsReady ? !visiblePoints.length : wantDensity && !grouped.size;
      status("empty", empty && !filtered, state.hours === 24
        ? "No tree-cover hotspots here in the last 24 hours. Try 7 days or zoom out."
        : "No tree-cover hotspots here in the last 7 days. Try zooming out.");
      status("no-results", empty && filtered);
      status("error", false);
    } catch {
      if (token !== update || active !== version) return;
      activePoints = [];
      visiblePoints = [];
      selected = undefined;
      if (mapReady) {
        cartography!.setDensity([]);
        cartography!.setPoints([], cutoff);
      }
      listMessage = "The hotspot list is unavailable.";
      updateList();
      void showDetail();
      status("empty", false);
      status("no-results", false);
      status("error", true, "A published map file could not be loaded. Retry to check for a newer version.");
    } finally {
      if (token === update) {
        loading = false;
        status("loading", false);
      }
    }
  }

  async function startCartography() {
    function syncView() {
      const { lat, lng, zoom } = cameraFrom(cartography!);
      find("[data-map-view]").textContent =
        `${Math.abs(lat).toFixed(2)}° ${lat < 0 ? "S" : "N"}, ${lng.toFixed(2)}° E · z${zoom.toFixed(1)}`;
    }
    startingCartography = true;
    shimmer.hidden = false;
    try {
      const [module, bounds] = await Promise.all([mapModule, state.camera ? undefined : resolveMapBounds(location.hash, version)]);
      if (!module) throw new Error("Map renderer unavailable");
      framedBounds = bounds;
      cartography = module.makeCartography(find("[data-map-surface]"), state.camera, theme(), () => version!.terrain(), {
        moved: () => {
          syncView();
          if (settingView) return;
          fitPhoneBounds = false;
          followSelection = false;
          state.camera = cameraFrom(cartography!);
          writeState(false);
          void refresh();
        },
        select: id => choose(id, false),
        status: renderStatus,
      }, bounds, fitPadding());
      await cartography.loaded;
      cartography.setTheme(theme());
      mapReady = true;
      syncView();
      root.querySelectorAll<HTMLElement>("[data-map-tools]").forEach(tool => { tool.hidden = false; });
      void syncRecurrence();
      void syncOutlook();
      void startSatellite();
      void refresh();
    } catch {
      renderStatus("The interactive map needs WebGL. Use the hotspot list to browse observations.");
      sheet.dispatchEvent(new CustomEvent("sheet-static", { detail: true }));
    } finally {
      startingCartography = false;
      shimmer.hidden = find("[data-map-state=loading]").hidden;
    }
  }

  async function load(revalidate = false) {
    const token = ++attempt;
    ++update;
    loading = true;
    status("loading", true);
    status("error", false);
    try {
      const publication = openPublication(root.dataset.endpoint!, location.href);
      const next = publication.version(await publication.latest(revalidate));
      if (token !== attempt) return;
      version = next;
      legacyRecords = new Map();
      const metadataFiles = Promise.all([
        next.freshness().catch(() => undefined), next.rights().catch(() => undefined),
      ]);
      void syncRecurrence();
      void syncOutlook();
      const cutoff = find<HTMLTimeElement>("[data-map-cutoff]");
      cutoff.dateTime = next.snapshot.map_as_of;
      cutoff.title = snapshotLabel(next.snapshot.map_as_of);
      cutoff.textContent = phone.matches ? `${clock.format(new Date(cutoff.dateTime))} IST` : cutoff.title;
      detailId = "";
      form.hidden = false;
      if (!cartography && !startingCartography) void startCartography();
      const observations = refresh();
      const [freshness, rights] = await metadataFiles;
      if (token !== attempt) return;
      const stale = Date.now() - Date.parse(next.snapshot.map_as_of) >= publicationStaleAfter;
      const delayed = metadata(freshness, stale);
      const original = `Map cutoff ${snapshotLabel(next.snapshot.map_as_of)} (${elapsed(next.snapshot.map_as_of)}).`;
      status("delayed", stale || delayed, stale ? `The published map is stale. ${original}` :
        `One or more feeds are delayed. ${original}`);
      const upstream = rights?.upstream ?? [];
      const derived = rights?.derived_data;
      const credits = [
        ...(derived ? [external(derived.url, `${derived.credit} · ${derived.license}`)] : []),
        ...upstream.filter(item => item.id !== "cdse").map(item => external(item.url, `${item.credit} · ${item.terms}`)),
        external(sentinel, sentinelObservationCredit(upstream.find(item => item.id === "cdse")?.credit)),
        external("https://doi.org/10.25921/fd45-gt74", "NOAA NCEI ETOPO 2022 · CC0 1.0"),
        external(terrainLicence, terrainCredit),
        ...(satelliteControl ? [external(gibs, gibsAcknowledgement)] : [])];
      find("[data-map-rights] ul").replaceChildren(...credits.map(link => {
        const item = element("li");
        item.append(link);
        return item;
      }), element("li", terrainNotice));
      await observations;
    } catch {
      if (token !== attempt) return;
      loading = false;
      status("loading", false);
      sheet.dispatchEvent(new Event("sheet-reveal"));
      if (!version) {
        find("[data-map-cutoff]").textContent = "No map update";
        metadata(undefined, false);
      }
      status("error", true, version ?
        "The latest publication is unavailable. Previously loaded observations may be out of date." :
        "The published observation files are missing or could not be reached.");
    }
  }

  const scrubber = find("[data-map-scrubber]");
  const legend = find<HTMLDetailsElement>(".map-legend details");
  const caption = find("[data-list-caption]");
  const railHeader = caption.parentElement!;
  function syncPanels() {
    const panelOpen = Object.values(panels).some(({ panel }) => !panel.hidden);
    stage.toggleAttribute("data-phone-panel", phone.matches && panelOpen);
    resultsSheet.hidden = phone.matches && (panelOpen || !inspector.hidden);
  }
  function setPanel(name: keyof typeof panels, open: boolean, focus = true) {
    const { panel, button } = panels[name];
    if (open) {
      if (phone.matches) {
        const other = name === "layers" ? "filters" : "layers";
        if (!panels[other].panel.hidden) setPanel(other, false, false);
      }
      if (name === "filters") legend.open = false;
    }
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    syncPanels();
    if (focus) (open ? panel.querySelector("button") : button)?.focus({ preventScroll: true });
  }
  function placeControls() {
    if (phone.matches) {
      form.insertBefore(panels.layers.button, panels.filters.button);
      stage.append(panels.filters.panel);
      find("[data-phone-scrub]").append(scrubber);
      find("[data-phone-legend]").append(legend);
      find("[data-phone-list-caption]").append(caption);
      if (Object.values(panels).every(({ panel }) => !panel.hidden)) setPanel("filters", false, false);
    } else {
      tools.prepend(panels.layers.button);
      form.append(panels.filters.panel);
      form.insertBefore(scrubber, panels.filters.button);
      find("[data-desktop-legend]").append(legend);
      railHeader.append(caption);
    }
    const cutoff = find<HTMLTimeElement>("[data-map-cutoff]");
    if (cutoff.dateTime) cutoff.textContent = phone.matches ? `${clock.format(new Date(cutoff.dateTime))} IST` : cutoff.title;
    syncPanels();
  }
  phone.addEventListener("change", placeControls);
  for (const name of ["layers", "filters"] as const) {
    const { button, panel } = panels[name];
    button.addEventListener("click", () => setPanel(name, panel.hidden));
    panel.querySelector("button")?.addEventListener("click", () => setPanel(name, false));
    panel.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setPanel(name, false);
    });
  }
  legend.addEventListener("toggle", () => {
    if (legend.open && !phone.matches) setPanel("filters", false, false);
  });
  root.addEventListener("click", event => {
    const target = event.target as Node;
    if (!phone.matches && !panels.filters.panel.contains(target) && !panels.filters.button.contains(target)) {
      setPanel("filters", false, false);
    }
    for (const details of [legend, find<HTMLDetailsElement>("[data-map-feed-details]"), find<HTMLDetailsElement>("[data-map-rights]")]) {
      if (!details.contains(target)) details.open = false;
    }
  });
  summary.addEventListener("toggle", () => { if (summary.open) updateRegionSummary(summary); });
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-sort]")) {
    button.addEventListener("click", () => {
      sort = button.dataset.sort as Sort;
      for (const choice of root.querySelectorAll("[data-sort]")) choice.setAttribute("aria-pressed", String(choice === button));
      limit = maxRows;
      if (version) updateList();
      if (sort === "hottest" && visiblePoints.some(({ properties: p }) => !p.satellite && p.frp_mw == null)) void refresh();
    });
  }
  root.addEventListener("change", event => {
    const input = event.target as HTMLInputElement;
    if (!["source", "confidence", "window", "layer", "hexagons"].includes(input.name)) return;
    if (input.name === "window") {
      state.hours = Number(input.value);
      state.age = state.hours;
      forceLoad = false;
    } else if (input.name === "hexagons") state.hexagons = input.value === "all" ? "all" : "tree";
    else if (input.name === "source") state.source = sourceInput.value as Source;
    else if (input.name === "confidence") state.confidence = confidenceInput.value as Confidence;
    else if (input.name === "layer") {
      const layer = input.value as Layer;
      if (input.checked) state.layers.add(layer);
      else state.layers.delete(layer);
    }
    limit = maxRows;
    syncControls();
    writeState(true);
    void refresh();
  });
  ageInput.addEventListener("input", () => {
    state.age = oldestHours[ageInput.valueAsNumber];
    syncControls();
    writeState(false);
    void refresh();
  });
  loadLayers.addEventListener("click", () => { forceLoad = true; void refresh(); });
  find("[data-map-state=error] [data-async-retry]").addEventListener("click", () => { void load(true); });
  function clearSelection() {
    const id = state.id;
    choose("", false);
    const row = list.querySelector<HTMLButtonElement>(`button[data-hotspot="${CSS.escape(id)}"]`);
    const fallback = phone.matches ? find("[data-sheet-handle]") : find("[data-sort=newest]");
    (row ?? fallback).focus();
  }
  find("[data-clear-selection]").addEventListener("click", clearSelection);
  inspector.addEventListener("keydown", event => {
    if (event.key === "Escape") clearSelection();
  });
  more.addEventListener("click", () => {
    const previous = limit;
    limit += maxRows;
    updateList();
    list.querySelectorAll("button")[previous]?.focus();
  });
  list.addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-hotspot]");
    if (button) choose(button.dataset.hotspot!, true);
  });
  list.addEventListener("keydown", event => {
    const rows = Array.from(list.querySelectorAll("button"));
    const index = rows.indexOf(event.target as HTMLButtonElement);
    const destination = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 }[event.key];
    if (destination === undefined || index < 0) return;
    event.preventDefault();
    rows[Math.max(0, Math.min(rows.length - 1, destination))]?.focus();
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-zoom]")) {
    button.addEventListener("click", () => {
      const map = cartography!.map;
      if (button.dataset.zoom === "india") {
        if (phone.matches && !panels.layers.panel.hidden) setPanel("layers", false);
        framedBounds = undefined;
        map.fitBounds(nationalBounds, { padding: fitPadding() });
      }
      else if (button.dataset.zoom === "in") map.zoomIn();
      else map.zoomOut();
    });
  }
  addEventListener("popstate", async () => {
    state = readState(new URLSearchParams(location.search));
    if (outlookToggle) outlookToggle.checked = new URLSearchParams(location.search).get("outlook") === "1";
    void syncOutlook();
    if (recurrenceToggle) recurrenceToggle.checked = new URLSearchParams(location.search).get("recurrence") === "1";
    void syncRecurrence();
    if (satelliteControl) readSatellite();
    if (cartography) {
      const next = state;
      const bounds = next.camera ? undefined : await resolveMapBounds(location.hash, version);
      if (next !== state) return;
      framedBounds = bounds;
      fitPhoneBounds = !next.camera;
      followSelection = false;
      settingView = true;
      if (next.camera) cartography.map.jumpTo({ center: [next.camera.lng, next.camera.lat], zoom: next.camera.zoom });
      else cartography.map.fitBounds(bounds ?? nationalBounds, { padding: fitPadding(), duration: 0 });
      settingView = false;
    }
    satellite?.set(satelliteOn ? "latest" : "map");
    syncControls();
    void refresh();
  });
  satelliteControl?.addEventListener("change", event => {
    satelliteOn = (event.target as HTMLInputElement).value === "satellite";
    writeState(true);
    satellite?.set(satelliteOn ? "latest" : "map");
  });
  if (recurrenceToggle) {
    recurrenceToggle.checked = new URLSearchParams(location.search).get("recurrence") === "1";
    if (recurrenceToggle.checked) setPanel("layers", true, false);
    recurrenceToggle.addEventListener("change", () => {
      writeState(true);
      void syncRecurrence();
      void refresh();
    });
  }
  if (outlookToggle) {
    outlookToggle.checked = new URLSearchParams(location.search).get("outlook") === "1";
    if (outlookToggle.checked) setPanel("layers", true, false);
    outlookToggle.addEventListener("change", () => {
      writeState(true);
      void syncOutlook();
    });
  }
  const updateTheme = () => {
    if (mapReady) cartography!.setTheme(theme());
    void recurrence?.then(layer => layer.render(), () => {});
  };
  new MutationObserver(updateTheme).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  dark.addEventListener("change", updateTheme);
  placeControls();
  syncControls();
  void load();
}
