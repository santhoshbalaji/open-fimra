import { Map as MapLibreMap, Popup, type ExpressionSpecification, type GeoJSONSource, type ImageSource,
  type LngLatBoundsLike, type MapGeoJSONFeature } from "maplibre-gl";
import type { Feature, FeatureCollection, Point, Polygon, Position } from "geojson";
import { cellToBoundary, cellToLatLng, isValidCell, latLngToCell } from "h3-js";
import tokens from "../../../../../docs/design-system/tokens.json";
import placement from "../../assets/fire-map/etopo-placement.json";
import { asset } from "../paths";
import { mapSymbolImage, sourceLabels, type MapTheme, type RampStep } from "../map-symbols";
import { ageHours, confidenceClass, hour, publicSources, type HotspotFeature, type Source } from "./publication";
import "maplibre-gl/dist/maplibre-gl.css";

export const nationalBounds: LngLatBoundsLike = [[67, 6.3], [98, 37]];
export const nationalPadding = { top: 42, left: 16, right: 16, bottom: 12 };
export const pointZoom = 6.4;
export const maxZoom = 13;
export const layers = ["density", "hotspots", "hillshade", "tree"] as const;
export type Layer = typeof layers[number];
export const defaultLayers = ["density", "hotspots", "hillshade", "tree"] as const;
export type Camera = { lng: number; lat: number; zoom: number };
export type Cell = { id: string; total: number; other: number };
export const pointCell = (point: HotspotFeature, resolution: number) =>
  latLngToCell(point.geometry.coordinates[1], point.geometry.coordinates[0], resolution);
type CellProperties = { id: string; total: number; other: number };
export const cameraBounds: [[number, number], [number, number]] = [[45, -6], [120, 50]];
const imageCoordinates = placement as [[number, number], [number, number], [number, number], [number, number]];
const { map: palette } = tokens;
const densityFade: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], pointZoom, 1, 7.8, 0];
const densityOpacity: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], pointZoom, palette.density.opacity, 7.8, 0];
const pointFade: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], 6.15, 0, 7.55, 1];
const otherDensityOpacity: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], pointZoom, 0, 7.8, 0.48, 10.5, 0.12, 13, 0.05];
const physicalLabels = [
  ["Himalaya", 82.2, 30.5], ["Thar Desert", 71.1, 27.3], ["Satpura Range", 78.38, 22.46],
  ["Western Ghats", 75, 15.8], ["Nilgiri Hills", 76.62, 11.55], ["Lushai Hills", 92.72, 23.48],
  ["Arabian Sea", 67.8, 15.1, true], ["Bay of Bengal", 87.2, 15, true], ["Indian Ocean", 82, 7.4, true],
] as const;
const trees = [
  { id: "satpura", bounds: [78.18, 22.28, 78.58, 22.64] },
  { id: "nilgiris", bounds: [76.42, 11.37, 76.82, 11.73] },
  { id: "lushai", bounds: [92.52, 23.3, 92.92, 23.66] },
] as const;

const featureCollection = <T extends Point | Polygon, P>(features: Feature<T, P>[] = []): FeatureCollection<T, P> =>
  ({ type: "FeatureCollection", features });

export function ageIndex(observedAt: string, cutoff: number): RampStep {
  const hours = (cutoff - Date.parse(observedAt)) / hour;
  return Math.max(0, ageHours.findLastIndex(start => hours >= start)) as RampStep;
}

function sprite(text: string, foreground: string, halo: string, kind: "land" | "water" | "count") {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const font = kind === "water" ? "italic 25px Georgia" : kind === "land" ? "600 19px system-ui" : "700 20px system-ui";
  const spacing = kind === "land" ? "1.5px" : "0px";
  ctx.letterSpacing = spacing;
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 12;
  canvas.height = 32;
  ctx.font = font;
  ctx.letterSpacing = spacing;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = kind === "count" ? 2 : 6;
  ctx.strokeStyle = halo;
  ctx.strokeText(text, canvas.width / 2, 16);
  ctx.fillStyle = foreground;
  ctx.fillText(text, canvas.width / 2, 16);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

const densityOutline = (theme: MapTheme) =>
  theme === "light" ? palette.light.selectionHalo : palette.dark.densityOutline;

function ramp(input: ExpressionSpecification, colors: string[]): ExpressionSpecification {
  return ["step", input, colors[0], 4, colors[1], 10, colors[2], 20, colors[3]];
}

export function makeCartography(container: HTMLElement, camera: Camera | null, theme: MapTheme, callbacks: {
  moved: () => void;
  select: (id: string) => void;
  status: (message: string) => void;
}) {
  const map = new MapLibreMap({
    container, attributionControl: false, maplibreLogo: false, dragRotate: false, pitchWithRotate: false,
    touchPitch: false, maxPitch: 0, minZoom: 2, maxZoom, maxBounds: cameraBounds, renderWorldCopies: false,
    pixelRatio: Math.min(devicePixelRatio, 2),
    ...(camera ? { center: [camera.lng, camera.lat], zoom: camera.zoom } :
      { bounds: nationalBounds, fitBoundsOptions: { padding: nationalPadding } }),
    style: {
      version: 8,
      sources: {
        physical: { type: "geojson", data: featureCollection() },
        labels: { type: "geojson", data: featureCollection(physicalLabels.map(([label, lng, lat]) => ({
          type: "Feature", geometry: { type: "Point", coordinates: [lng, lat] }, properties: { label },
        }))) },
        density: { type: "geojson", data: featureCollection<Polygon, CellProperties>() },
        centers: { type: "geojson", data: featureCollection<Point, CellProperties>() },
        hotspots: { type: "geojson", data: featureCollection() },
        highlight: { type: "geojson", data: featureCollection() },
      },
      layers: [
        { id: "ocean", type: "background", paint: { "background-color": palette[theme].canvas } },
        { id: "land", type: "fill", source: "physical", filter: ["==", ["get", "layer"], "land"], paint: { "fill-color": palette[theme].land } },
        { id: "water", type: "fill", source: "physical", filter: ["==", ["get", "layer"], "lakes"], paint: { "fill-color": palette[theme].water } },
        { id: "coast", type: "line", source: "physical", filter: ["==", ["get", "layer"], "land"],
          paint: { "line-color": palette[theme].coastline, "line-width": 0.9, "line-opacity": 0.75 } },
        { id: "rivers", type: "line", source: "physical", filter: ["==", ["get", "layer"], "rivers"],
          paint: { "line-color": palette[theme].river, "line-width": ["interpolate", ["linear"], ["zoom"], 4, 0.45, 10, 1.3] } },
        { id: "density", type: "fill", source: "density", paint: {
          "fill-color": ramp(["get", "total"], palette.density[theme]),
          "fill-outline-color": densityOutline(theme), "fill-opacity": densityOpacity,
        } },
        { id: "other-density", type: "fill", source: "density", filter: [">", ["get", "other"], 0], paint: {
          "fill-color": ramp(["get", "other"], palette.density[theme]),
          "fill-outline-color": densityOutline(theme), "fill-opacity": otherDensityOpacity,
        } },
        { id: "density-count", type: "symbol", source: "centers", layout: {
          "icon-image": ["get", "totalLabel"], "icon-padding": 1, "symbol-sort-key": ["-", ["get", "total"]],
        }, paint: { "icon-opacity": densityFade } },
        { id: "other-count", type: "symbol", source: "centers", minzoom: 7.5, maxzoom: 11,
          filter: [">", ["get", "other"], 0], layout: { "icon-image": ["get", "otherLabel"], "icon-padding": 2 },
          paint: { "icon-opacity": ["interpolate", ["linear"], ["zoom"], 7.5, 0, 8, 0.85, 9.5, 0.65, 11, 0] } },
        { id: "hotspots", type: "symbol", source: "hotspots", minzoom: 6.15, layout: {
          "icon-image": ["get", "symbol"], "icon-overlap": "cooperative",
          "icon-size": ["interpolate", ["linear"], ["zoom"], 6.15, 0.58, 7.6, 0.92, 13, 1.2],
        }, paint: { "icon-opacity": pointFade } },
        { id: "highlight", type: "symbol", source: "highlight", layout: {
          "icon-image": ["get", "symbol"], "icon-size": 1.42, "icon-allow-overlap": true, "icon-ignore-placement": true,
        } },
        // Higher layers reserve symbol space first. Keep physical names legible
        // over fills and let regular hotspots and cell counts yield to them.
        { id: "labels", type: "symbol", source: "labels", layout: {
          "icon-image": ["concat", "label-", ["get", "label"]], "icon-padding": 3,
          "icon-offset": ["interpolate", ["linear"], ["zoom"], 6, ["literal", [0, 0]], 8, ["literal", [0, -52]]],
        } },
      ],
    },
  });
  const physical = fetch(asset("fire-map/physical.json")).then(async response => {
    if (!response.ok) throw new Error("Physical basemap unavailable");
    return response.json() as Promise<FeatureCollection>;
  }).catch(() => {
    callbacks.status("Some basemap features are unavailable.");
    return undefined;
  });
  const tooltip = new Popup({ closeButton: false, closeOnClick: false, offset: 12, className: "fire-tooltip" });
  let ready = false;
  let currentTheme = theme;
  let enabled = new Set<Layer>(defaultLayers);
  let matchingPoints: HotspotFeature[] = [];
  let cutoff = 0;
  let retainedSelection: HotspotFeature | undefined;
  let hover: HotspotFeature | undefined;
  let lastCells: Cell[] = [];
  const sprites = new Set<string>();

  function image(id: string, data: ImageData) {
    if (map.hasImage(id)) map.updateImage(id, data);
    else map.addImage(id, data, { pixelRatio: 2 });
  }

  function registerSymbols() {
    for (const source of Object.values(publicSources)) for (const confidence of ["high", "nominal", "low"] as const) {
      for (const age of [0, 1, 2, 3] as const) for (const selected of [false, true]) {
        const id = [source, confidence, age, Number(selected)].join("-");
        image(id, mapSymbolImage({ kind: "hotspot", source, confidence, age, selected }, currentTheme));
      }
    }
    for (const [label, , , water] of physicalLabels) image(`label-${label}`, sprite(
      water ? label : label.toUpperCase(), palette[currentTheme].physicalLabel,
      palette[currentTheme].labelHalo, water ? "water" : "land"));
    for (const id of sprites) {
      map.removeImage(id);
    }
    sprites.clear();
  }

  function pointData(point: HotspotFeature, selected = false): Feature<Point, { id: string; symbol: string }> {
    const p = point.properties;
    return { type: "Feature", geometry: point.geometry, properties: {
      id: p.hotspot_id,
      symbol: [publicSources[p.source], confidenceClass(p.confidence), ageIndex(p.observed_at, cutoff), Number(selected)].join("-"),
    } };
  }

  function highlight() {
    const points = [hover, retainedSelection]
      .filter((point, index, all): point is HotspotFeature => Boolean(point && (index || point !== all[1])));
    (map.getSource("highlight") as GeoJSONSource).setData(featureCollection(points.map(p => pointData(p, true))));
  }

  function setPoints(points: HotspotFeature[], asOf: number, selected?: HotspotFeature) {
    matchingPoints = points;
    cutoff = asOf;
    retainedSelection = selected;
    if (hover && !points.includes(hover)) {
      hover = undefined;
      tooltip.remove();
    }
    (map.getSource("hotspots") as GeoJSONSource).setData(featureCollection(points.map(p => pointData(p))));
    highlight();
  }

  const formatCount = (count: number) => count > 99 ? "99+" : count.toString();
  function countSymbol(count: number) {
    const text = formatCount(count);
    const id = "count-" + text;
    if (!sprites.has(id)) {
      const pale = currentTheme === "light" ? count < 10 : count >= 10;
      image(id, sprite(text, pale ? palette.light.ageOutline : palette.dark.ageOutline,
        pale ? palette.light.labelHalo : palette.dark.labelHalo, "count"));
      sprites.add(id);
    }
    return id;
  }

  function setDensity(cells: Cell[]) {
    lastCells = cells;
    const polygons: Feature<Polygon, CellProperties>[] = [];
    const centers: Feature<Point, CellProperties>[] = [];
    for (const { id, total, other } of cells) {
      if (!isValidCell(id)) continue;
      const ring = cellToBoundary(id, true) as Position[];
      const [lat, lng] = cellToLatLng(id);
      const properties = { id, total, other, totalLabel: countSymbol(total), otherLabel: countSymbol(other) };
      polygons.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [ring] }, properties });
      centers.push({ type: "Feature", geometry: { type: "Point", coordinates: [lng, lat] }, properties });
    }
    (map.getSource("density") as GeoJSONSource).setData(featureCollection(polygons));
    (map.getSource("centers") as GeoJSONSource).setData(featureCollection(centers));
  }

  const reliefThemes = new Map<string, MapTheme>();

  function updateRelief(id: string, prefix: string, coordinates: typeof imageCoordinates, before: string, visible: boolean) {
    const existing = map.getSource<ImageSource>(id);
    if (visible) {
      const url = asset(`fire-map/${prefix}-${currentTheme}.webp`);
      if (!existing) {
        map.addSource(id, { type: "image", url, coordinates });
        map.addLayer({ id, type: "raster", source: id, paint: {
          "raster-fade-duration": 0,
          "raster-opacity": id === "hillshade" ? ["interpolate", ["linear"], ["zoom"], 6.5, 1, 8, 0] : 1,
        } }, before);
      } else if (reliefThemes.get(id) !== currentTheme) existing.updateImage({ url });
      reliefThemes.set(id, currentTheme);
    }
    if (map.getLayer(id)) visibility([id], visible);
  }

  function updateTerrain() {
    const zoom = map.getZoom();
    const showHillshade = enabled.has("hillshade");
    updateRelief("hillshade", "etopo", imageCoordinates, "water", zoom < 8 && showHillshade);
    for (const { id, bounds: [w, s, e, n] } of trees) {
      const visible = zoom >= 8.5 && map.getBounds().intersects([[w, s], [e, n]]);
      const coordinates = [[w, n], [e, n], [e, s], [w, s]] as typeof imageCoordinates;
      const tree = `tree-${id}`;
      const relief = `relief-${id}`;
      const showTree = visible && enabled.has("tree");
      updateRelief(relief, `${id}-relief`, coordinates, map.getLayer(tree) ? tree : "water", visible && showHillshade);
      if (showTree && !map.getLayer(tree)) {
        map.addSource(tree, { type: "image", url: asset(`fire-map/${id}-tree.webp`), coordinates });
        map.addLayer({ id: tree, type: "raster", source: tree, paint: {
          "raster-opacity": 0.63, "raster-fade-duration": 0,
        } }, "water");
      }
      if (map.getLayer(tree)) visibility([tree], showTree);
    }
  }

  function visibility(names: string[], visible: boolean) {
    for (const name of names) map.setLayoutProperty(name, "visibility", visible ? "visible" : "none");
  }

  function applyLayers(active: Set<Layer>, showDensity: boolean, pointsReady: boolean) {
    enabled = active;
    visibility(["density", "density-count"], enabled.has("density") && showDensity);
    visibility(["other-density", "other-count"], enabled.has("density") && showDensity && pointsReady && enabled.has("hotspots"));
    visibility(["hotspots", "highlight"], enabled.has("hotspots") && pointsReady);
    map.setPaintProperty("density", "fill-opacity", pointsReady && enabled.has("hotspots")
      ? densityOpacity : palette.density.opacity);
    map.setPaintProperty("density-count", "icon-opacity", pointsReady && enabled.has("hotspots") ? densityFade : 1);
    updateTerrain();
  }

  function setTheme(next: MapTheme) {
    if (next === currentTheme) return;
    currentTheme = next;
    const colors = palette[next];
    map.setPaintProperty("ocean", "background-color", colors.canvas);
    map.setPaintProperty("land", "fill-color", colors.land);
    map.setPaintProperty("coast", "line-color", colors.coastline);
    map.setPaintProperty("water", "fill-color", colors.water);
    map.setPaintProperty("rivers", "line-color", colors.river);
    map.setPaintProperty("density", "fill-color", ramp(["get", "total"], palette.density[next]));
    map.setPaintProperty("other-density", "fill-color", ramp(["get", "other"], palette.density[next]));
    for (const name of ["density", "other-density"]) map.setPaintProperty(name, "fill-outline-color", densityOutline(next));
    registerSymbols();
    setDensity(lastCells);
    updateTerrain();
  }

  function lookForPoint(features: MapGeoJSONFeature[]) {
    const point = features.find(f => f.layer.id === "hotspots" || f.layer.id === "highlight");
    return matchingPoints.find(p => p.properties.hotspot_id === point?.properties.id);
  }
  const interactive = ["highlight", "hotspots", "density", "other-density"];
  map.on("mousemove", event => {
    if (!ready) return;
    const features = map.queryRenderedFeatures(event.point, { layers: interactive });
    const point = lookForPoint(features);
    const cell = features.find(f => f.layer.id === (map.getZoom() >= 7.8 && enabled.has("hotspots") &&
      map.getLayoutProperty("hotspots", "visibility") !== "none" ? "other-density" : "density"));
    map.getCanvas().style.cursor = point || cell ? "pointer" : "";
    if (point !== hover) {
      hover = point;
      highlight();
    }
    if (point) {
      const p = point.properties;
      tooltip.setText(`${sourceLabels[publicSources[p.source as Source]]} · ${p.tree_cover_share.toFixed(0)}% tree cover`);
    } else if (cell) {
      const count = cell.layer.id === "other-density" ? cell.properties.other : cell.properties.total;
      tooltip.setText(`${count.toLocaleString("en-IN")} observations in this cell`);
    } else {
      tooltip.remove();
      return;
    }
    tooltip.setLngLat(event.lngLat).addTo(map);
  });
  map.getCanvas().addEventListener("mouseleave", () => {
    hover = undefined;
    if (ready) highlight();
    tooltip.remove();
  });
  map.on("click", event => {
    const features = map.queryRenderedFeatures(event.point, { layers: interactive });
    const point = lookForPoint(features);
    if (point) {
      callbacks.select(point.properties.hotspot_id);
      return;
    }
    const cell = features.find(f => f.layer.id === "density" || f.layer.id === "other-density");
    if (cell && map.getZoom() < 10) {
      map.easeTo({ center: event.lngLat, zoom: Math.max(7.8, map.getZoom() + 1.5) });
    }
  });
  map.on("moveend", () => {
    if (!ready) return;
    updateTerrain();
    callbacks.moved();
  });
  map.on("error", () => callbacks.status("Some map layers could not be drawn. The hotspot list is still available."));
  map.getCanvas().setAttribute("aria-label", "Satellite hotspot map");
  map.getCanvas().setAttribute("role", "img");
  const loaded = new Promise<void>(resolve => map.once("style.load", () => {
    registerSymbols();
    void physical.then(collection => {
      if (collection) (map.getSource("physical") as GeoJSONSource).setData(collection);
    });
    ready = true;
    resolve();
  }));
  return { map, loaded, setPoints, setDensity, applyLayers, setTheme };
}

export type Cartography = ReturnType<typeof makeCartography>;
