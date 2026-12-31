import type { GeoJSONSource } from "maplibre-gl";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { archiveSeasonYear, seasonMonths } from "../../lib/fire-map/archive-seasons";
import { monthName } from "../../lib/fire-map/months";
import { nearbyBounds, nearbyDay, nearbyHistory, type NearbyPoint } from "../../lib/fire-map/nearby-history";
import type { PublishedVersion } from "../../lib/fire-map/publication";
import { formatCount } from "../../lib/numbers";
import { seasonLabel } from "../../lib/portal/charts";
import { element } from "../../lib/portal/dom";
import { drawBig } from "../draw";
import { historyMonths, historyTitle } from "../history";
import { copyText } from "../copy";
import { css } from "./colours";
import type { FireMapCanvas } from "./canvas";
import "./nearby-panel.css";

const pointWords = ([lon, lat]: NearbyPoint) =>
  `${Math.abs(lat).toFixed(2)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lon).toFixed(2)}° ${lon < 0 ? "W" : "E"}`;

function showSeasons(host: HTMLElement, { counts, past, current, currentYear, includesFire, complete }: Awaited<ReturnType<typeof nearbyHistory>>) {
  const intro = element("p", "Hotspots in forest or tree cover seen within 5 km, by season.");
  const note = element("p", "Finished months use the middle of each cell within about 5 km. Farmland is not included. Several hotspots can come from the same fire.", "note");
  const seasons = [{ year: currentYear, span: `So far${current.length ? " · Nov" + (current.length > 1 ? "–" + monthName(current.at(-1)!).slice(0, 3) : "") : ""}`, months: current, includesFire },
    ...past.map(row => ({ year: archiveSeasonYear(row.key)!, span: row.key.startsWith("2023-")
      ? "Part season, from Feb 2024" : row.span, months: seasonMonths(archiveSeasonYear(row.key)!), includesFire: false }))];
  const rows = seasons.map(row => {
    const available = row.months.filter(key => counts.has(key));
    const total = available.length ? available.reduce((sum, key) => sum + counts.get(key)!, 0) : null;
    const peak = available.reduce<string | undefined>((most, key) => counts.get(key)! > (most ? counts.get(most)! : 0) ? key : most, undefined);
    return { ...row, total, peak, missing: row.months.some(key => key >= "2024-02" && !counts.has(key)) };
  });
  if (rows.every(row => row.total === null)) throw new Error("No history coverage");
  if (rows.every(row => !row.total)) {
    host.replaceChildren(intro, element("p", complete && [...counts.values()].every(count => count === 0)
      ? "No hotspots in forest or tree cover were recorded within 5 km since February 2024. Satellites can miss small or short fires, and clouds can hide heat."
      : "No hotspots were recorded in the months we have. Some months are unavailable. Satellites can miss small or short fires, and clouds can hide heat."), note);
    return;
  }
  const maximum = Math.max(1, ...rows.map(row => row.total ?? 0));
  const list = element("ul", "", "nearby-seasons");
  const title = element("h3"), bars = element("div", "", "months");
  bars.dataset.nearbyBars = "";
  const buttons: HTMLButtonElement[] = [];
  function select(row: typeof rows[number]) {
    buttons.forEach((button, index) => button.setAttribute("aria-pressed", String(rows[index] === row)));
    title.textContent = `Months in ${seasonLabel(row.year)}`;
    const keys = seasonMonths(row.year);
    historyMonths(bars, null, title.textContent, keys, keys.map(key => counts.get(key) ?? null));
  }
  for (const row of rows) {
    const button = element("button"), label = element("span"), bar = element("span", "", "nearby-bar");
    const display = element("span", row.total === null ? "–" : formatCount(row.total), "nearby-number");
    button.type = "button";
    label.append(element("b", seasonLabel(row.year)), element("small", row.span + (row.missing ? " · Some months missing" : "")));
    if (row.includesFire) display.append(element("small", "including this fire"));
    else if (row.peak) display.append(element("small", `Most in ${monthName(row.peak).slice(0, 3)}`));
    const ink = element("i");
    ink.style.inlineSize = `${100 * (row.total ?? 0) / maximum}%`;
    bar.setAttribute("aria-hidden", "true");
    bar.append(ink);
    button.append(label, bar, display);
    button.onclick = () => select(row);
    buttons.push(button);
    const item = element("li");
    item.append(button);
    list.append(item);
  }
  const latest = rows.find(row => row.year < currentYear && !!row.total) ?? rows.find(row => row.total !== null)!;
  select(latest);
  host.replaceChildren(intro, list, title, bars, note);
}

export function seenSection(version: PublishedVersion, at: NearbyPoint, options: {
  open?: boolean; fire?: string; changed?: (open: boolean) => void; section?: HTMLDetailsElement;
} = {}) {
  const section = options.section ?? element("details"), summary = element("summary"), body = element("div");
  const focused = section.contains(document.activeElement);
  const status = element("p", "", "note"), retry = element("button", "Try again", "more");
  const result = element("div");
  section.dataset.seenBefore = "";
  summary.append(element("b", historyTitle), element("small", "Within 5 km"));
  status.setAttribute("role", "status");
  retry.type = "button";
  retry.hidden = true;
  body.append(status, retry, result);
  section.replaceChildren(summary, body);
  if (focused) summary.focus({ preventScroll: true });
  let busy = false, ready = false;
  async function load() {
    if (busy || ready) return;
    busy = true;
    status.hidden = false;
    retry.hidden = true;
    status.textContent = "Checking past seasons within 5 km…";
    try {
      showSeasons(result, await nearbyHistory(version, at, options.fire));
      ready = status.hidden = true;
    } catch {
      status.textContent = "Couldn’t load past seasons within 5 km.";
      retry.hidden = false;
    } finally { busy = false; }
  }
  retry.onclick = () => void load();
  section.open = Boolean(options.open);
  let wasOpen = section.open;
  section.addEventListener("toggle", () => {
    if (section.open === wasOpen) return;
    wasOpen = section.open;
    options.changed?.(section.open);
    if (section.open) void load();
  });
  if (section.open) {
    options.changed?.(true);
    void load();
  }
  return section;
}

export function pointPanel(version: PublishedVersion, at: NearbyPoint, district: string, state: string, back: () => void) {
  const host = element("div"), top = element("div", "", "between"), nav = element("button", "", "back");
  const heading = element("h2", `Place in ${district}`), share = element("button", "Share", "more");
  const locationLine = element("p", [district === state ? undefined : state, pointWords(at), "Within 5 km"].filter(Boolean).join(" · "), "sub");
  const total = element("div", "", "total"), number = element("div", "–", "big");
  const caution = element("p", "Possible fires, not confirmed.", "sub");
  const status = element("p", "", "note");
  const folds = element("div", "", "folds");
  const arrow = element("b", "←");
  arrow.setAttribute("aria-hidden", "true");
  host.dataset.nearbyPlace = "";
  heading.dataset.panelTitle = "";
  heading.tabIndex = -1;
  nav.type = share.type = "button";
  nav.append(arrow, element("span", district));
  nav.onclick = back;
  const copied = element("p", "", "hint");
  copied.setAttribute("role", "status");
  share.onclick = () => void copyText(location.href, copied, "Address copied.");
  top.append(nav, share);
  number.dataset.nearbyCount = "";
  total.append(number, element("p", "hotspots within 5 km in the last 24 hours"));
  status.setAttribute("role", "status");
  status.textContent = "Checking the last 24 hours…";
  const retry = element("button", "Try again", "more");
  retry.type = "button";
  async function loadDay() {
    status.textContent = "Checking the last 24 hours…";
    try {
      const points = await nearbyDay(version, at);
      drawBig(number, formatCount(points.length));
      if (points.length) status.hidden = true;
      else status.replaceChildren(element("strong", "No hotspots seen in the last 24 hours."),
        " Satellites pass a few times a day, and clouds can hide a fire. This does not mean there is no fire.");
    } catch {
      status.replaceChildren("Couldn’t load hotspots for the last 24 hours. ", retry);
    }
  }
  retry.onclick = () => void loadDay();
  void loadDay();
  folds.append(seenSection(version, at, { open: true }));
  host.append(top, heading, locationLine, total, caution, status, copied, folds);
  return host;
}

export function nearbyRing({ map, labelMarker }: FireMapCanvas) {
  const label = element("span", "5 km", "nearby-ring-label");
  label.setAttribute("aria-hidden", "true");
  const marker = labelMarker(label);
  const empty: FeatureCollection = { type: "FeatureCollection", features: [] };
  const id = "nearby-ring", edge = `${id}-edge`, centre = `${id}-centre`;
  map.addSource(id, { type: "geojson", data: empty });
  for (const [layer, width] of [[edge, 4], [id, 2]] as const) map.addLayer({
    id: layer, source: id, type: "line", filter: ["==", ["geometry-type"], "LineString"],
    layout: { "line-cap": "round" }, paint: { "line-width": width, "line-dasharray": [2, 1.4] },
  });
  map.addLayer({ id: centre, source: id, type: "circle", filter: ["==", ["geometry-type"], "Point"],
    paint: { "circle-radius": 5, "circle-stroke-width": 2 } });
  const feature = (geometry: Geometry): Feature => ({ type: "Feature", properties: {}, geometry });
  return (at?: NearbyPoint) => {
    const source = map.getSource<GeoJSONSource>(id);
    marker.remove();
    if (!at || !source) { source?.setData(empty); return; }
    const [west, south, east, north] = nearbyBounds(at);
    const coords = Array.from({ length: 65 }, (_, i) => {
      const angle = i * Math.PI / 32;
      return [at[0] + Math.cos(angle) * (east - west) / 2, at[1] + Math.sin(angle) * (north - south) / 2];
    });
    source.setData({ type: "FeatureCollection", features: [
      feature({ type: "LineString", coordinates: coords }), feature({ type: "Point", coordinates: at }),
    ] });
    map.setPaintProperty(edge, "line-color", css("map-edge"));
    map.setPaintProperty(id, "line-color", css("here"));
    map.setPaintProperty(centre, "circle-color", css("here"));
    map.setPaintProperty(centre, "circle-stroke-color", css("map-edge"));
    marker.setLngLat([at[0], north]).addTo(map);
  };
}
