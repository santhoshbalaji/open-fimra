import { addProtocol, Map as MapLibreMap, Popup, type ExpressionSpecification, type GeoJSONSource, type ImageSource,
  type LngLatBoundsLike, type MapGeoJSONFeature } from "maplibre-gl";
import type { Feature, FeatureCollection, Point, Polygon, Position } from "geojson";
import { cellToBoundary, cellToLatLng, isValidCell, latLngToCell } from "h3-js";
import tokens from "../../../../../docs/design-system/tokens.json";
import placement from "../../assets/fire-map/etopo-placement.json";
import { asset } from "../paths";
import { mapSymbolImage, sourceLabels, type MapTheme, type RampStep } from "../map-symbols";
import type { Protocol } from "pmtiles";
import { ageHours, confidenceClass, hour, publicSources, type HotspotFeature, type Source,
  type TerrainLayer, type TerrainUrls } from "./publication";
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
const terrainStart = 5;
const reliefFullZoom = 6;
const overviewFadeEnd = 7;
let protocol: Protocol | undefined;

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

export function makeCartography(container: HTMLElement, camera: Camera | null, theme: MapTheme,
  terrainUrls: () => Promise<TerrainUrls>, callbacks: {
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
      ...(matchMedia("(prefers-reduced-motion: reduce)").matches ? { transition: { duration: 0 } } : {}),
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

  let overviewTheme: MapTheme | undefined;
  let requestedTerrain = false;

  async function attachTerrain(layer: TerrainLayer, url: string) {
    const { PMTiles, Protocol, TileType } = await import("pmtiles");
    if (!protocol) {
      const handler = new Protocol();
      const transparentTile = Uint8Array.from(atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII="),
      byte => byte.charCodeAt(0));
      addProtocol("pmtiles", async (request, abort) => {
        const response = await handler.tile(request, abort);
        // Transparent raster data lets MapLibre complete sparse tile requests.
        return response.data === null ? { data: transparentTile } : response;
      });
      protocol = handler;
    }
    const archive = new PMTiles(url);
    const header = await archive.getHeader();
    if (header.tileType !== TileType.Webp && header.tileType !== TileType.Png) return;
    protocol.add(archive);
    map.addSource(layer, { type: "raster", url: `pmtiles://${url}`, tileSize: 256 });
    // Keep the raster basemap below water, density cells and hotspot symbols.
    map.addLayer({ id: layer, type: "raster", source: layer, minzoom: terrainStart,
      paint: { "raster-fade-duration": 0 },
    }, layer === "terrain" && map.getLayer("tree") ? "tree" : "water");
    updateTerrain();
  }

  function updateTerrain() {
    const showHillshade = enabled.has("hillshade");
    const showTree = enabled.has("tree");
    const hasRelief = Boolean(map.getLayer("terrain"));
    const relief = palette.relief[currentTheme];
    if (showHillshade) {
      const url = asset(`fire-map/etopo-${currentTheme}.webp`);
      const overview = map.getSource<ImageSource>("hillshade");
      if (!overview) {
        map.addSource("hillshade", { type: "image", url, coordinates: imageCoordinates });
        map.addLayer({ id: "hillshade", type: "raster", source: "hillshade",
          paint: { "raster-fade-duration": 0 } },
        hasRelief ? "terrain" : map.getLayer("tree") ? "tree" : "water");
      } else if (overviewTheme !== currentTheme) {
        overview.updateImage({ url });
      }
      overviewTheme = currentTheme;
      // Detailed relief is transparent on flat ground. Retain the overview
      // beneath it and ease it back once the detailed layer reaches full strength.
      map.setPaintProperty("hillshade", "raster-opacity", ["interpolate", ["linear"], ["zoom"],
        reliefFullZoom, 1, overviewFadeEnd, hasRelief ? relief.overviewOpacity : 0.68]);
    }
    if (map.getLayer("hillshade")) visibility(["hillshade"], showHillshade);
    if (hasRelief) {
      visibility(["terrain"], showHillshade);
      map.setPaintProperty("terrain", "raster-opacity", ["interpolate", ["linear"], ["zoom"],
        terrainStart, 0, reliefFullZoom, relief.detailOpacity]);
      map.setPaintProperty("terrain", "raster-brightness-min", relief.shadowBrightness);
    }
    if (map.getLayer("tree")) {
      visibility(["tree"], showTree);
      map.setPaintProperty("tree", "raster-opacity", ["interpolate", ["linear"], ["zoom"],
        terrainStart + 0.5, 0, reliefFullZoom + 0.5, currentTheme === "light" ? 0.38 : 0.29]);
      map.setPaintProperty("tree", "raster-brightness-max", currentTheme === "light" ? 0.55 : 1);
    }
    requestTerrain();
  }

  function requestTerrain() {
    if (!requestedTerrain && map.getZoom() >= terrainStart &&
        (enabled.has("hillshade") || enabled.has("tree"))) {
      requestedTerrain = true;
      void terrainUrls().then(urls => {
        for (const layer of ["terrain", "tree"] as const) {
          const url = urls[layer];
          if (url) void attachTerrain(layer, url).catch(() => {});
        }
      }).catch(() => {});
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
  map.on("zoom", () => {
    if (ready) requestTerrain();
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
