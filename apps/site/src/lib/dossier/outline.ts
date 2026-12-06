import type { FeatureCollection, Geometry, Position } from "geojson";
import placement from "../../assets/fire-map/etopo-placement.json";
import { mapHost, publication } from "../fire-map/config";
import { asset } from "../paths";
import { pageHref } from "../pages";
import { element, graphic, link } from "../portal/dom";
import { timeLabel } from "../timestamps";
import { dossierCopy as c } from "./copy";
import type { EventSummary, Outline } from "./data";

export type Bounds = [number, number, number, number];
export const reliefCorners = placement as [[number, number], [number, number], [number, number], [number, number]];
const mercator = (latitude: number) => Math.log(Math.tan(Math.PI / 4 + latitude * Math.PI / 360)) * 180 / Math.PI;
const toRadians = Math.PI / 180;
const earthRadiusKm = 6371;

async function physicalBasemap(): Promise<FeatureCollection> {
  const response = await fetch(asset("fire-map/physical.json"), { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error("Physical basemap unavailable");
  return response.json();
}

function polygons(shape: Outline) {
  return shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;
}

export function drawOutline(svg: SVGSVGElement, shape: Outline, bounds: Bounds) {
  const [west, south, east, north] = bounds;
  const cos = Math.cos((south + north) / 2 * toRadians);
  const scale = Math.min(540 / ((east - west) * cos), 210 / (north - south));
  const d = polygons(shape).flatMap(polygon => polygon.map(ring => ring.map(([lon, lat], i) =>
    `${i ? "L" : "M"}${(300 + (lon - (west + east) / 2) * scale * cos).toFixed(1)},${(135 - (lat - (south + north) / 2) * scale).toFixed(1)}`,
  ).join("") + "Z")).join("");
  svg.replaceChildren(graphic("path", { d, class: "dossier-outline-shape", "fill-rule": "evenodd" }));
}

export function outlineArea(shape: Outline) {
  const ringArea = (ring: Position[]) => Math.abs(ring.reduce((area, [lon, lat], index) => {
    const [nextLon, nextLat] = ring[(index + 1) % ring.length];
    return area + (nextLon - lon) * toRadians * (Math.sin(lat * toRadians) + Math.sin(nextLat * toRadians));
  }, 0)) * earthRadiusKm ** 2 / 2;
  return polygons(shape).reduce((area, [outer, ...holes]) => area + ringArea(outer)
    - holes.reduce((sum, hole) => sum + ringArea(hole), 0), 0);
}

function extent(shapes: Outline[]): Bounds | undefined {
  const patch: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const shape of shapes) for (const polygon of polygons(shape)) for (const ring of polygon) {
    for (const [lon, lat] of ring) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      patch[0] = Math.min(patch[0], lon);
      patch[1] = Math.min(patch[1], lat);
      patch[2] = Math.max(patch[2], lon);
      patch[3] = Math.max(patch[3], lat);
    }
  }
  return patch.every(Number.isFinite) ? patch : undefined;
}

function locator(bounds: Bounds, physical: Promise<FeatureCollection>) {
  const [west, south, east, north] = bounds;
  const longitude = (west + east) / 2;
  const latitude = (south + north) / 2;
  const width = 620, height = 350;
  const span = Math.max(.46, (east - west) * 1.7, (mercator(north) - mercator(south)) * (width / height) * 1.7);
  const scale = width / span;
  const project = (lon: number, lat: number) =>
    [width / 2 + (lon - longitude) * scale, height / 2 - (mercator(lat) - mercator(latitude)) * scale] as const;
  const path = (rings: Position[][], close = false) => rings.map(ring => ring.map(([lon, lat], index) =>
    (index ? "L" : "M") + project(lon, lat).map(value => value.toFixed(1)).join(",")).join("") + (close ? "Z" : "")).join("");

  const svg = graphic("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", class: "dossier-locator" });
  const background = graphic("g");
  const fills = graphic("g");
  const relief = graphic("g");
  const lines = graphic("g");
  const outlines = graphic("g");
  svg.append(background, fills, relief, lines, outlines);
  const [x, y] = project(...reliefCorners[0]);
  const [right, bottom] = project(...reliefCorners[2]);
  const overview = graphic("svg", { viewBox: "0 0 100 110", class: "dossier-map-overview", "aria-hidden": "true" });
  for (const theme of ["light", "dark"]) {
    const image = { preserveAspectRatio: "none", href: asset(`fire-map/etopo-${theme}.webp`), class: `dossier-relief-${theme}` };
    relief.append(graphic("image", { ...image, x, y, width: right - x, height: bottom - y }));
    overview.append(graphic("image", { ...image, width: 100, height: 110 }));
  }
  // The regional inset gives inland fires geographic context at close zoom.
  overview.append(graphic("circle", {
    cx: 100 * (width / 2 - x) / (right - x), cy: 110 * (height / 2 - y) / (bottom - y), r: 3.5,
    class: "dossier-map-overview-point",
  }));

  function physicalPath(geometry: Geometry) {
    switch (geometry.type) {
      case "Polygon": return path(geometry.coordinates, true);
      case "MultiPolygon": return geometry.coordinates.map(rings => path(rings, true)).join("");
      case "LineString": return path([geometry.coordinates]);
      case "MultiLineString": return path(geometry.coordinates);
      default: return "";
    }
  }
  void physical.then(({ features }) => {
    for (const { properties, geometry } of features) {
      if (!properties || !geometry) continue;
      const d = physicalPath(geometry);
      if (!d) continue;
      if (properties.layer === "land") {
        fills.append(graphic("path", { d, class: "dossier-locator-land", "fill-rule": "evenodd" }));
        lines.append(graphic("path", { d, class: "dossier-locator-coast" }));
      } else if (properties.layer === "rivers" || properties.layer === "lakes") {
        lines.append(graphic("path", { d, class: `dossier-locator-${properties.layer}`, "fill-rule": "evenodd" }));
      }
    }
  }).catch(() => { /* The local terrain image remains visible. */ });

  function draw(current: Outline, earlier: Outline[], label: string) {
    svg.setAttribute("aria-label", label + " on a terrain and coastline basemap");
    outlines.replaceChildren(...earlier.map(shape => graphic("path", {
      d: polygons(shape).map(rings => path(rings, true)).join(""),
      class: "dossier-outline-earlier", "fill-rule": "evenodd",
    })), graphic("path", {
      d: polygons(current).map(rings => path(rings, true)).join(""),
      class: "dossier-outline-shape", "fill-rule": "evenodd",
    }));
  }

  const coordinates = (lat: number, lon: number) =>
    `${Math.abs(lat).toFixed(3)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lon).toFixed(3)}° ${lon < 0 ? "W" : "E"}`;
  const centre = element("span", coordinates(latitude, longitude), "dossier-map-coordinate mono");
  const kilometresPerUnit = 111.195 * Math.cos(latitude * toRadians) / scale;
  const maximum = kilometresPerUnit * 116;
  const power = 10 ** Math.floor(Math.log10(maximum));
  const distance = ([5, 2, 1].find(step => step * power <= maximum) ?? 1) * power;
  const bar = element("span", `${distance} km`, "dossier-map-scale");
  bar.style.inlineSize = `${100 * distance / kilometresPerUnit / width}%`;
  const fallback = element("div", "", "dossier-map-fallback");
  fallback.append(svg, overview, centre, bar);
  return { fallback, draw, latitude, longitude, span };
}

export function outlinePanel(event: EventSummary, combined?: Outline | null, loading?: Node | null) {
  const detail = event.dossier;
  const rows = [...(detail?.passes?.rows ?? [])].sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at));
  const passes = rows.flatMap(row => row.outline ? [{ ...row, outline: row.outline }] : []);
  const bounds = extent([...(combined ? [combined] : []), ...passes.map(row => row.outline)]);
  const panel = element("section", "", "surface-card dossier-location");
  const heading = element("h2", "Where the satellites saw heat");
  const header = element("div", "", "dossier-section-heading");
  header.append(heading);
  panel.append(header);
  if (!bounds) {
    panel.append(loading ?? element("p", c.outlineMissing, "dossier-inset"));
    return panel;
  }

  const physical = physicalBasemap();
  const { fallback, draw, latitude, longitude, span } = locator(bounds, physical);
  const zoom = Math.max(2, Math.min(13, Math.log2(360 / span)));
  const view = [longitude.toFixed(4), latitude.toFixed(4), zoom.toFixed(2)].join(",");
  const mapUrl = new URL((!publication && mapHost) || pageHref("map"), location.href);
  mapUrl.searchParams.set("view", view);
  header.append(link("Open on Fire Map", mapUrl.href));
  const mapFrame = element("div", "", "dossier-map-frame");
  const interactive = element("div", "", "dossier-map");
  interactive.hidden = true;
  mapFrame.append(fallback, interactive);

  const status = element("p", "", "dossier-muted");
  status.setAttribute("role", "status");
  status.hidden = true;
  const open = element("button", c.openMap, "atlas-control");
  const close = element("button", "Show map preview", "atlas-control");
  open.type = close.type = "button";
  close.hidden = true;
  const controls = element("div", "", "dossier-map-controls");
  const selected = passes.at(-1);
  let shape = selected?.outline ?? combined!;
  let earlier = passes.slice(0, -1).map(row => row.outline);
  const legend = element("div", "", "dossier-map-key");
  const selectedKey = element("span", selected ? "Selected VIIRS pass" : c.outlineOverview, "dossier-key-selected");
  const earlierKey = element("span", "Earlier passes", "dossier-key-earlier");
  earlierKey.hidden = !earlier.length;
  legend.append(selectedKey, earlierKey, element("span", "Terrain and water: NOAA ETOPO · Natural Earth"));
  draw(shape, earlier, selected ? "Latest VIIRS pass" : c.outlineOverview);
  if (passes.length > 1 || (passes.length && combined)) {
    const label = element("label", c.choosePass);
    const picker = element("select", "", "atlas-control");
    if (combined) picker.add(new Option(c.outlineOverview, "combined"));
    passes.forEach(({ satellite, observed_at }, i) => {
      picker.add(new Option(`${satellite ?? "VIIRS"} · ${timeLabel(observed_at)}`, String(i)));
    });
    picker.value = String(passes.length - 1);
    label.append(picker);
    controls.append(label);
    picker.addEventListener("change", () => {
      const index = Number(picker.value);
      shape = picker.value === "combined" ? combined! : passes[index].outline;
      earlier = picker.value === "combined" ? [] : passes.slice(0, index).map(row => row.outline);
      selectedKey.textContent = picker.value === "combined" ? c.outlineOverview : "Selected VIIRS pass";
      earlierKey.hidden = !earlier.length;
      draw(shape, earlier, picker.selectedOptions[0].text);
      update?.(shape, earlier);
    });
  }
  controls.append(open, close, status);
  const note = element("p", c.outlineDescription, "dossier-muted");
  const footer = element("div", "", "dossier-inset");
  footer.append(legend, note, controls);
  if (detail?.passes?.partial || detail?.overview_partial || event.footprint?.partial) {
    footer.append(element("p", c.outlinePartial, "dossier-muted"));
  }
  panel.append(mapFrame, footer);

  let update: ((current: Outline, previous: Outline[]) => void) | undefined;
  let destroy: (() => void) | undefined;
  function restore() {
    destroy?.();
    destroy = update = undefined;
    interactive.hidden = close.hidden = true;
    open.hidden = fallback.hidden = false;
  }
  open.addEventListener("click", async () => {
    open.disabled = true;
    status.hidden = false;
    status.textContent = c.openingMap;
    try {
      const { createOutlineMap, mapStyles } = await import("./map");
      await mapStyles;
      interactive.dataset.loading = "";
      interactive.hidden = false;
      const map = createOutlineMap(interactive, bounds, shape, earlier, physical);
      update = map.update;
      destroy = map.destroy;
      await map.ready;
      fallback.hidden = open.hidden = status.hidden = true;
      delete interactive.dataset.loading;
      close.hidden = false;
      if (document.activeElement === document.body || document.activeElement === open) close.focus();
    } catch {
      restore();
      status.textContent = "The interactive map is unavailable. The map preview is still shown.";
    } finally {
      open.disabled = false;
    }
  });
  close.addEventListener("click", () => {
    restore();
    open.focus();
  });
  return panel;
}
