import { svgIcon } from "../../components/ui/icons";
import { sourceLabels, symbolPaths, treeLayerLabel, type Confidence, type MapTheme } from "../map-symbols";
import { snapshotLabel } from "../timestamps";
import { sentinel, sentinelObservationCredit, terrainCredit, terrainLicence, terrainNotice } from "../credits";
import type { Cartography } from "./cartography";
import { ageIndex, cameraBounds, layers, maxZoom, nationalBounds, nationalPadding, pointCell, pointZoom,
  type Camera, type Cell, type Layer } from "./map-view";
import { ageBuckets, confidenceClass, hour, initialLayers, openPublication, publicSources,
  type Freshness, type HotspotFeature, type PublishedVersion, type Source } from "./publication";
import { feedIcon, feedLabels, feedState, newestObservation } from "./feed-status";
import { outlookEnabled, recurrenceEnabled } from "./config";
import type { bindOutlook } from "./outlook-map";
import type { bindRecurrence } from "./recurrence-map";

const number = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 });
const sourceName = (source: Source) => sourceLabels[publicSources[source]] ?? source;
const shortSource: Record<Source, string> = { firms: "NASA FIRMS", noaa_nodd: "NOAA VIIRS", cdse: "Sentinel-3", lsasaf: "EUMETSAT" };
const oldestHours = [6, 24, 72, 168];
const maxRows = 60;
const publicationStaleAfter = 2 * hour;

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
    source: Object.hasOwn(publicSources, source) ? source : "",
    confidence: ["high", "nominal", "low"].includes(confidence) ? confidence : "",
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
  const states = Array.from(root.querySelectorAll<HTMLElement>("[data-map-state]"));
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const theme = (): MapTheme => (document.documentElement.dataset.theme ?? (dark.matches ? "dark" : "light")) === "dark" ? "dark" : "light";
  const recurrenceToggle = recurrenceEnabled ? root.querySelector<HTMLInputElement>("[data-recurrence-toggle]") : null;
  const outlookToggle = outlookEnabled ? root.querySelector<HTMLInputElement>("[data-outlook-toggle]") : null;
  let outlook: Promise<ReturnType<typeof bindOutlook>> | undefined;
  let recurrence: Promise<ReturnType<typeof bindRecurrence>> | undefined;
  let state = readState(new URLSearchParams(location.search));
  let version: PublishedVersion | undefined;
  let cartography: Cartography | undefined;
  let startingCartography = false;
  const mapModule = import("./cartography").catch(() => null);
  let mapReady = false;
  let forceLoad = false;
  let attempt = 0;
  let update = 0;
  let detailUpdate = 0;
  let limit = maxRows;
  let activePoints: HotspotFeature[] = [];
  let visiblePoints: HotspotFeature[] = [];
  let selected: HotspotFeature | undefined;
  let detailId = "";
  let loading = false;
  let settingView = false;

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

  function status(name: string, visible: boolean, text?: string) {
    const notice = states.find(node => node.dataset.mapState === name)!;
    notice.hidden = !visible;
    if (text) notice.querySelector("p > span")!.textContent = text;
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
    find<HTMLOutputElement>("[data-map-age]").value = state.age > 24 ? `${state.age / 24} d` : `${state.age} h`;
    sourceInput.value = state.source;
    confidenceInput.value = state.confidence;
    for (const layer of layers) find<HTMLInputElement>(`[name=layer][value=${layer}]`).checked = state.layers.has(layer);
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
      hotspot: state.id,
      view: state.camera ? `${state.camera.lng.toFixed(4)},${state.camera.lat.toFixed(4)},${state.camera.zoom.toFixed(2)}` : "",
    })) {
      if (value || key === "layers" && value === "") url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
  }

  function metadata(freshness?: Freshness) {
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
    const details = find("[data-map-feed-details]");
    details.hidden = false;
    const summary = find("[data-feed-summary]");
    summary.textContent = `${current} feed${current === 1 ? "" : "s"} current`;
    summary.dataset.status = delayed ? "delayed" : "";
    return delayed;
  }

  function updateList(message?: string) {
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement.dataset.hotspot : undefined;
    const cutoff = Date.parse(version!.snapshot.map_as_of);
    const count = visiblePoints.length;
    const countLabel = `${number.format(count)} tree-cover hotspot${count === 1 ? "" : "s"}`;
    find("[data-list-count]").textContent = message ?? (count ? `${countLabel} in view` : "No tree-cover hotspots in view.");
    sheet.dispatchEvent(new CustomEvent("sheet-count", { detail: message ? "" : countLabel }));
    find("[data-list-empty]").hidden = Boolean(message || visiblePoints.length);
    const rows = visiblePoints.slice(0, limit).map(point => {
      const p = point.properties;
      const row = element("li");
      const button = element("button");
      button.type = "button";
      button.dataset.hotspot = p.hotspot_id;
      button.setAttribute("aria-pressed", String(p.hotspot_id === state.id));
      const [lng, lat] = point.geometry.coordinates;
      const place = [p.district, p.state].filter(Boolean).join(", ") || `${lat.toFixed(2)}° N, ${lng.toFixed(2)}° E`;
      const text = element("span");
      text.append(element("strong", place), time(p.observed_at), element("small", sourceName(p.source)));
      button.append(hotspotSymbol(point, cutoff), text);
      row.append(button);
      return row;
    });
    list.replaceChildren(...rows);
    if (focused) Array.from(list.querySelectorAll("button")).find(button => button.dataset.hotspot === focused)?.focus({ preventScroll: true });
    more.hidden = visiblePoints.length <= limit;
    const summary = find<HTMLDetailsElement>("[data-region-summary]");
    const states = new Map<string, { name: string; count: number; districts: Map<string, { name: string; count: number }> }>();
    for (const { properties: p } of visiblePoints) {
      if (!p.state) continue;
      const key = p.state_lgd_code || p.state;
      const entry = states.get(key) ?? { name: p.state, count: 0, districts: new Map() };
      entry.count++;
      if (p.district) {
        const key = p.district_lgd_code || p.district;
        const district = entry.districts.get(key) ?? { name: p.district, count: 0 };
        district.count++;
        entry.districts.set(key, district);
      }
      states.set(key, entry);
    }
    summary.hidden = !states.size;
    summary.querySelector("ul")!.replaceChildren(...Array.from(states.values(), ({ name, count, districts }) => {
      const item = element("li", `${name} · ${number.format(count)}`);
      if (districts.size) {
        const list = element("ul");
        list.append(...Array.from(districts.values(), d => element("li", `${d.name} · ${number.format(d.count)}`)));
        item.append(list);
      }
      return item;
    }));
  }

  async function showDetail(point?: HotspotFeature) {
    const id = point?.properties.hotspot_id ?? "";
    if (detailId === id) return;
    detailId = id;
    const token = ++detailUpdate;
    inspector.hidden = !point;
    detailContent.replaceChildren();
    if (!point) return;
    const p = point.properties;
    const [lng, lat] = point.geometry.coordinates;
    const heading = element("p", sourceName(p.source));
    const coordinates = element("p", `${lat.toFixed(4)}° N, ${lng.toFixed(4)}° E`);
    const fields = element("dl");
    function field(label: string, value: Node | string) {
      const definition = element("dd");
      definition.append(value);
      fields.append(element("dt", label), definition);
    }
    field("Observation time", time(p.observed_at));
    field(treeLayerLabel, `${number.format(p.tree_cover_share)}%`);
    if (p.state) field("Location", [p.district, p.state].filter(Boolean).join(", "));
    const sourceRecords = element("div", "Loading source records…");
    sourceRecords.setAttribute("aria-live", "polite");
    detailContent.append(heading, coordinates, fields, sourceRecords);
    try {
      const { record, linked, download } = await version!.detail(p);
      if (token !== detailUpdate) return;
      field("Satellite", record.satellite || "Unreported");
      field("Fire radiative power", record.frp_mw ? `${number.format(Number(record.frp_mw))} MW` : "Unreported");
      field("Footprint (scan × track)", record.scan_m && record.track_m ?
        `${number.format(Number(record.scan_m))} × ${number.format(Number(record.track_m))} m` : "Unreported");
      field("Source confidence", record.confidence || "Unreported");
      const links = element("ul");
      for (const s of linked) {
        const item = element("li", `Record ${s.id} · ${sourceName(s.source)}`);
        item.append(element("br"), `${[s.satellite, s.product].filter(Boolean).join(" · ")} `, time(s.observed_at));
        links.append(item);
      }
      sourceRecords.replaceChildren(element("strong", "Linked source records"), links, external(download, "Download the daily records (CSV)"));
    } catch {
      if (token !== detailUpdate) return;
      const retry = element("button", "Retry source records");
      retry.type = "button";
      retry.addEventListener("click", () => { detailId = ""; void showDetail(point); });
      sourceRecords.replaceChildren(element("p", "The source records could not be loaded."), retry);
    }
  }

  function choose(id: string, move: boolean) {
    if (!version) return;
    selected = activePoints.find(point => point.properties.hotspot_id === id);
    state.id = selected ? id : "";
    if (selected && move && cartography) {
      settingView = true;
      cartography.map.jumpTo({ center: selected.geometry.coordinates as [number, number],
        zoom: Math.max(8, cartography.map.getZoom()) });
      settingView = false;
      state.camera = cameraFrom(cartography);
    }
    writeState(true);
    if (selected) {
      sheet.dispatchEvent(new CustomEvent("sheet-reveal"));
      const index = visiblePoints.indexOf(selected);
      if (index >= limit) limit = index + 1;
    }
    if (mapReady) cartography!.setPoints(activePoints, Date.parse(version!.snapshot.map_as_of), selected);
    updateList();
    void showDetail(selected);
    if (move) void refresh();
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
    const wantDensity = !state.confidence && (budget.overview || forceLoad || zoom >= pointZoom);
    const resolution = zoom < pointZoom ? 3 : zoom < 8 ? 4 : zoom < 10 ? 5 : 6;
    const first = loading;
    if (first || (wantWeek && !activePoints.length)) status("loading", true);
    loadLayers.hidden = forceLoad || (state.hours === 168 ? wantWeek : wantDay) && (wantDensity || !!state.confidence);
    try {
      const [points, density] = await Promise.all([
        wantWeek ? active.weekPoints(weekBounds) : wantDay ? active.dayPoints("points") : Promise.resolve([]),
        wantDensity ? active.cells(resolution) : Promise.resolve([]),
      ]);
      if (token !== update || active !== version) return;
      const pointsReady = wantWeek || wantDay;
      const useListDensity = wantDensity && pointsReady && state.hexagons === "tree";
      const grouped = new Map<string, Cell>();
      for (const [id, land, source, age, count] of useListDensity ? [] : density) {
        if (state.hexagons === "tree" && land !== "in_tree_cover") continue;
        const ageIndex = ageBuckets.indexOf(age);
        if (ageIndex < 0 || oldestHours[ageIndex] > state.age || state.source && source !== state.source) continue;
        const cell = grouped.get(id) ?? { id, total: 0, other: 0 };
        cell.total += count;
        cell.other += count;
        grouped.set(id, cell);
      }
      activePoints = points.filter(({ properties: p }) => (cutoff - Date.parse(p.observed_at)) < state.age * hour &&
        (!state.source || state.source === p.source) && (!state.confidence || state.confidence === confidenceClass(p.confidence)));
      for (const point of activePoints) {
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
      visiblePoints = activePoints.filter(p => !bounds || bounds.contains(p.geometry.coordinates as [number, number]))
        .sort((a, b) => Date.parse(b.properties.observed_at) - Date.parse(a.properties.observed_at));
      selected = activePoints.find(p => p.properties.hotspot_id === state.id);
      if (selected) {
        const index = visiblePoints.indexOf(selected);
        if (index >= limit) limit = index + 1;
        if (detailId !== state.id) sheet.dispatchEvent(new CustomEvent("sheet-reveal"));
      }
      updateList(pointsReady ? undefined : state.hours === 168
        ? "Zoom in to list seven-day hotspots in view."
        : "Load the hotspot list or zoom in to see points.");
      void showDetail(selected);
      if (mapReady) {
        cartography!.setDensity(Array.from(grouped.values()));
        cartography!.setPoints(activePoints, cutoff, selected);
        cartography!.applyLayers(state.layers, wantDensity, pointsReady);
      }
      const hexagonScope = state.hexagons === "tree" ? "Tree-cover hotspots" : "All-land observations";
      find("[data-map-mode]").textContent = recurrenceToggle?.checked ? "Detection recurrence · Archive grid at zoom 5 and above" :
        state.confidence ? "Confidence filter applies to tree-cover points" :
        zoom >= 7.8 && pointsReady && state.layers.has("hotspots") ? `Tree-cover points · ${hexagonScope} grouped in cells` :
        `${hexagonScope} grouped in hexagons`;
      const empty = wantDensity && grouped.size === 0 && points.length === 0 && !state.source;
      const filtered = Boolean(state.source || state.confidence || state.age !== state.hours);
      status("empty", empty);
      status("no-results", !empty && filtered && (wantDensity || pointsReady) && !grouped.size && !visiblePoints.length);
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
      updateList("The hotspot list is unavailable.");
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
    try {
      const module = await mapModule;
      if (!module) throw new Error("Map renderer unavailable");
      cartography = module.makeCartography(find("[data-map-surface]"), state.camera, theme(), () => version!.terrain(), {
        moved: () => {
          syncView();
          if (settingView) return;
          state.camera = cameraFrom(cartography!);
          writeState(false);
          void refresh();
        },
        select: id => choose(id, false),
        status: renderStatus,
      });
      await cartography.loaded;
      cartography.setTheme(theme());
      mapReady = true;
      syncView();
      root.querySelectorAll<HTMLElement>("[data-map-tools]").forEach(tool => { tool.hidden = false; });
      void syncRecurrence();
      void syncOutlook();
      void refresh();
    } catch {
      renderStatus("The interactive map needs WebGL. Use the hotspot list to browse observations.");
      sheet.dispatchEvent(new CustomEvent("sheet-static", { detail: true }));
    } finally {
      startingCartography = false;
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
      const metadataFiles = Promise.all([
        next.freshness().catch(() => undefined), next.rights().catch(() => undefined),
      ]);
      void syncRecurrence();
      void syncOutlook();
      find("[data-map-cutoff]").replaceChildren("Map cutoff ", time(next.snapshot.map_as_of), ` · ${elapsed(next.snapshot.map_as_of)}`);
      detailId = "";
      form.hidden = false;
      if (!cartography && !startingCartography) void startCartography();
      const observations = refresh();
      const [freshness, rights] = await metadataFiles;
      if (token !== attempt) return;
      const stale = Date.now() - Date.parse(next.snapshot.map_as_of) >= publicationStaleAfter;
      const delayed = metadata(freshness);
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
        external(terrainLicence, terrainCredit)];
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
      status("error", true, version ?
        "The latest publication is unavailable. Previously loaded observations may be out of date." :
        "The published observation files are missing or could not be reached.");
    }
  }

  const phone = matchMedia("(width < 768px)");
  const panels = root.querySelectorAll<HTMLDetailsElement>("details[name=fire-map-tools]");
  for (const panel of panels) panel.addEventListener("toggle", () => {
    if (panel.open && phone.matches) sheet.dispatchEvent(new Event("sheet-dismiss"));
  });
  sheet.addEventListener("sheet-change", event => {
    if (event instanceof CustomEvent && event.detail) panels.forEach(panel => { panel.open = false; });
  });

  form.addEventListener("submit", event => event.preventDefault());
  root.addEventListener("change", event => {
    const input = event.target as HTMLInputElement;
    if (!["source", "confidence", "window", "layer", "hexagons"].includes(input.name)) return;
    if (input.name === "window") {
      state.hours = Number(input.value);
      state.age = state.hours;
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
  find("[data-clear-selection]").addEventListener("click", () => {
    const row = Array.from(list.querySelectorAll("button")).find(button => button.dataset.hotspot === state.id);
    choose("", false);
    if (row) Array.from(list.querySelectorAll("button")).find(button => button.dataset.hotspot === row.dataset.hotspot)?.focus();
    else find<HTMLSelectElement>("[name=source]").focus();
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
      if (button.dataset.zoom === "india") map.fitBounds(nationalBounds, { padding: nationalPadding });
      else if (button.dataset.zoom === "in") map.zoomIn();
      else map.zoomOut();
    });
  }
  addEventListener("popstate", () => {
    state = readState(new URLSearchParams(location.search));
    if (outlookToggle) outlookToggle.checked = new URLSearchParams(location.search).get("outlook") === "1";
    void syncOutlook();
    if (recurrenceToggle) recurrenceToggle.checked = new URLSearchParams(location.search).get("recurrence") === "1";
    void syncRecurrence();
    settingView = true;
    if (cartography && state.camera) cartography.map.jumpTo({ center: [state.camera.lng, state.camera.lat], zoom: state.camera.zoom });
    else if (cartography) cartography.map.fitBounds(nationalBounds, { padding: nationalPadding, duration: 0 });
    settingView = false;
    syncControls();
    void refresh();
  });
  if (recurrenceToggle) {
    recurrenceToggle.checked = new URLSearchParams(location.search).get("recurrence") === "1";
    if (recurrenceToggle.checked) recurrenceToggle.closest("details")!.open = true;
    recurrenceToggle.addEventListener("change", () => {
      writeState(true);
      void syncRecurrence();
      void refresh();
    });
  }
  if (outlookToggle) {
    outlookToggle.checked = new URLSearchParams(location.search).get("outlook") === "1";
    if (outlookToggle.checked) outlookToggle.closest("details")!.open = true;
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
  syncControls();
  void load();
}
