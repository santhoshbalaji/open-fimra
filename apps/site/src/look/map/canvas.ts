import type { Park } from "../../lib/fire-map/parks";
import { addProtocol, Map as MapLibreMap, Marker, type ExpressionSpecification, type GeoJSONSource, type RasterTileSource } from "maplibre-gl";
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import type { Place } from "../../lib/portal/areas";
import { asset } from "../../lib/paths";
import type { FireGroup, HotspotFeature, IndiaMap } from "../../lib/fire-map/publication";
import { cameraBounds, maxZoom } from "../../lib/fire-map/map-camera";
import { satelliteZoom } from "../../../../../packages/satellite-pictures/satellite";
import type { Cell } from "./cells";
import { css, mapColours, nameFont, writeName } from "./colours";
import { openIndiaMap, type IndiaTiles, type TileView } from "../../../../../packages/india-map/tiles";
import { publicFiles } from "./archives";
import { boundsOf, closeZoom, fineCellZoom, outlineFor, shortName, type Bounds, type Labels, type Mark } from "./view";

/** The tree cover file starts at zoom 3. The map rounds to the nearest zoom, so tree cover shows from here on, and so do the names. */
const landZoom = 2.5;
const alertSign = "alert-sign";
const collection = (features: Feature[] = []): FeatureCollection => ({ type: "FeatureCollection", features });
const shape = (geometry: Geometry, properties: Record<string, unknown> = {}): Feature => ({ type: "Feature", geometry, properties });
/** Draws the dots of a past month in one tile. */
export type PlaybackPoint = { geometry: HotspotFeature["geometry"] | null; properties: Pick<HotspotFeature["properties"], "observed_at" | "hotspot_id"> };
export type MonthTiles = (zoom: number, x: number, y: number) => Promise<ImageBitmap | null>;
/** Let the map ask for each tile. Addresses change with the view, so it draws them again. */
function serveTiles(india: IndiaTiles) {
  let view: TileView | undefined;
  let month: MonthTiles | undefined;
  let revision = 0;
  addProtocol("fimra", async ({ url }) => {
    const [kind, , z, x, y] = url.slice("fimra://".length).split("/");
    const [zoom, column, row] = [z, x, y].map(Number);
    const picture = kind === "month" ? await month?.(zoom, column, row) : view && (kind === "base" ? await india.drawBase(zoom, column, row, view)
      : kind === "lines" ? await india.drawLines(zoom, column, row, view)
      : await india.drawFocus(zoom, column, row, kind, view.colours.india));
    return { data: picture ?? await createImageBitmap(new ImageData(1, 1)) };
  });
  return {
    set(next: TileView) { view = next; revision++; },
    setMonth(next?: MonthTiles) { month = next; revision++; },
    tiles: (kind: string) => [`fimra://${kind}/${revision}/{z}/{x}/{y}`],
  };
}

/** The oldest marks are pale, so they have a dark rim on a light map. */
const rim = (): ExpressionSpecification => ["match", ["get", "age"], [0, 1, 3], css("map-edge"), css("week-edge")];
const ages = (): ExpressionSpecification => ["match", ["get", "age"], 0, css("fire"), 1, css("fire-days"), 3, css("past"), css("fire-week")];
const near: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], closeZoom - .4, 0, closeZoom, 1];
const far: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], closeZoom - .4, 1, closeZoom, 0];
// A mark that has an outline gives way to it close in. A coarse pixel stays a mark.
const markOpacity: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"],
  closeZoom - .4, 1, closeZoom, ["case", ["get", "outlined"], 0, 1]];
// A dot is only the middle of a wide pixel. Over single houses it would point at one of them, so the outline stands alone.
const pointOpacity: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"],
  closeZoom - .4, 0, closeZoom, 1, 13, 1, 14, ["case", ["get", "outlined"], 0, 1]];
// The same holds for boundaries, which are drawn for a far wider view.
const lineOpacity: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], 13, 1, 14, 0];
const signSize = (scale = 1): ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], 2, .65 * scale, 3, scale];
const markSize = (scale = 1, gap = 0): ExpressionSpecification => ["interpolate", ["linear"], ["zoom"],
  2, ["+", gap, ["*", scale, ["min", 5, ["+", 1.5, ["*", .6, ["sqrt", ["get", "count"]]]]]]],
  3, ["+", gap, ["*", scale, ["min", 8, ["+", 2.6, ["*", .8, ["sqrt", ["get", "count"]]]]]]],
  5, ["+", gap, ["*", scale, ["min", 11, ["+", 3.8, ["sqrt", ["get", "count"]]]]]],
  9, ["+", gap, ["*", scale, ["min", 18, ["+", 5.5, ["*", 1.7, ["sqrt", ["get", "count"]]]]]]]];

const chosenRing = (radius: ExpressionSpecification, opacity: ExpressionSpecification | number) => ({
  "circle-radius": radius, "circle-opacity": 0, "circle-stroke-width": 2,
  "circle-stroke-color": css("map-line"), "circle-stroke-opacity": opacity,
});

export async function makeMap(container: HTMLElement, files: () => Promise<IndiaMap>, options: {
  bounds: Bounds;
  view?: { lng: number; lat: number; zoom: number };
  /** How far in the map may go. Without it, as far as the drawn land has detail. */
  closest?: number;
  /** The nearest mark to a press, and every mark that the press can mean. */
  mark: (group: string, all: string[], at: [lng: number, lat: number], reach: number) => void;
  /** Let the panel handle a ground press before choosing a state or district. The reach is in kilometres. */
  ground?: (at: [lng: number, lat: number], reach: number, close: boolean) => Promise<boolean>;
  /** An official alert, by its place in the list. */
  alert?: (order: number) => void;
  place: (state: string, district: string | null) => void;
  moved: (byHand: boolean) => void;
  hover: (text: string | null, x: number, y: number, middle?: Cell["middle"]) => void;
  trouble: () => void;
}) {
  const india = openIndiaMap(publicFiles(files), options.trouble);
  const tiles = serveTiles(india);
  let trees = true, districts = true;
  let satellite = false;
  let focus = "";
  const paint = () => tiles.set({ trees, districts, colours: mapColours() });
  paint();
  const raster = (kind: string, maxzoom: number, tileSize = 512) =>
    ({ type: "raster" as const, tiles: tiles.tiles(kind), tileSize, minzoom: 2, maxzoom });
  const baseLayer = { id: "base", type: "raster" as const, source: "base", paint: { "raster-fade-duration": 0 } };
  const { view, bounds: [west, south, east, north] } = options;
  const map = new MapLibreMap({
    container, attributionControl: false, maplibreLogo: false, dragRotate: false, pitchWithRotate: false, touchPitch: false,
    maxPitch: 0, minZoom: container.closest("[data-fire-map]") ? 2 : 2.5, maxZoom: options.closest ?? maxZoom, maxBounds: cameraBounds, renderWorldCopies: false, cooperativeGestures: false,
    pixelRatio: Math.min(devicePixelRatio, 2), fadeDuration: 0,
    ...(view ? { center: [view.lng, view.lat] as [number, number], zoom: view.zoom }
      : { bounds: [[west, south], [east, north]] as [[number, number], [number, number]], fitBoundsOptions: { padding: padding() } }),
    style: {
      version: 8,
      sources: {
        world: { type: "geojson", data: asset("fire-map/physical.json") },
        base: raster("base", 12),
        outlines: { type: "geojson", data: collection() },
        marks: { type: "geojson", data: collection(), promoteId: "id" },
        points: { type: "geojson", data: collection() },
        cells: { type: "geojson", data: collection(), tolerance: 0 },
        names: { type: "geojson", data: collection() },
        day: { type: "geojson", data: collection() },
        here: { type: "geojson", data: collection() },
        alerts: { type: "geojson", data: collection() },
        // Alert areas are a few kilometres wide. Far out, one sign stands for those close together.
        "alert-signs": { type: "geojson", data: collection(), cluster: true, clusterRadius: 24, clusterMaxZoom: 7,
          clusterProperties: { order: ["min", ["get", "order"]] } },
      },
      layers: [
        { id: "sea", type: "background", paint: { "background-color": css("map-sea") } },
        { id: "world", type: "fill", source: "world", filter: ["==", ["get", "layer"], "land"], paint: { "fill-color": css("map-land"), "fill-antialias": false } },
        baseLayer,
        // An area is not a place of a fire, so the ground stays visible in it. Far out the edge keeps a small area in sight.
        { id: "cells", type: "fill", source: "cells", paint: { "fill-opacity": ["interpolate", ["linear"], ["zoom"], 5, .55, 8, .28], "fill-antialias": false } },
        { id: "cell-line", type: "line", source: "cells", layout: { "line-join": "round" },
          paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 2.5, 2.2, 5, 1.6, 8, 1.15] } },
        // A transparent area still opens the alert when pressed. Only the edge colours the ground.
        { id: "alert-area", type: "fill", source: "alerts", paint: { "fill-opacity": 0 } },
        { id: "alert-line", type: "line", source: "alerts", minzoom: 6, layout: { "line-join": "round" },
          paint: { "line-width": 2, "line-dasharray": [2.5, 1.5] } },
        { id: "names", type: "symbol", source: "names", layout: {
          "icon-image": ["get", "image"], "icon-padding": 3, "symbol-sort-key": ["get", "order"],
        } },
        { id: "outline", type: "fill", source: "outlines", minzoom: closeZoom - .4, paint: { "fill-opacity": .16 } },
        { id: "outline-edge", type: "line", source: "outlines", minzoom: closeZoom - .4, layout: { "line-join": "round" },
          paint: { "line-width": 5, "line-opacity": near } },
        { id: "outline-line", type: "line", source: "outlines", minzoom: closeZoom - .4, layout: { "line-join": "round" },
          paint: { "line-width": 2.2, "line-opacity": near } },
        { id: "points", type: "circle", source: "points", minzoom: closeZoom - .4, paint: { "circle-radius": 5,
          "circle-stroke-width": 1.2, "circle-opacity": pointOpacity, "circle-stroke-opacity": pointOpacity } },
        { id: "chosen", type: "circle", source: "marks", filter: ["==", ["get", "id"], ""],
          paint: chosenRing(["interpolate", ["linear"], ["zoom"], 3, 12, 9, 22], far) },
        { id: "marks", type: "circle", source: "marks", layout: { "circle-sort-key": ["-", ["*", 100, ["-", 2, ["get", "age"]]], ["get", "count"]] },
          paint: { "circle-radius": markSize(), "circle-opacity": markOpacity, "circle-stroke-opacity": markOpacity } },
        { id: "alert-signs", type: "symbol", source: "alert-signs", maxzoom: 8, layout: {
          "icon-image": alertSign, "icon-size": signSize(), "icon-allow-overlap": true, "icon-ignore-placement": true } },
        { id: "day", type: "circle", source: "day", layout: { "circle-sort-key": ["case", ["get", "before"], 0, 1] }, paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 3, 2.6, 5, 3.6, 9, 6],
          "circle-opacity": ["case", ["get", "before"], .28, 1], "circle-stroke-opacity": ["case", ["get", "before"], .28, 1],
          "circle-stroke-width": ["case", ["get", "steady"], 2, ["get", "before"], 0, .8] } },
        { id: "here", type: "circle", source: "here", paint: { "circle-radius": 7, "circle-stroke-width": 3 } },
      ],
    },
  });
  map.touchZoomRotate.disableRotation();
  const surface = map.getCanvas();
  surface.setAttribute("role", "img");
  surface.setAttribute("aria-label", "Map of satellite hotspots in India");
  await new Promise<void>(resolve => map.once("style.load", () => resolve()));

  function padding() {
    const { width, height } = container.getBoundingClientRect();
    if (width < 700 && height < 390 && container.closest("[data-fire-map]")) return { top: 2, right: 38, bottom: 4, left: 6 };
    return width < 700 ? { top: 16, right: 8, bottom: 16, left: 8 } : { top: 36, right: 72, bottom: 48, left: 36 };
  }

  /** An open diamond, so an alert never looks like a hotspot and never covers one. */
  function drawAlertSign() {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const size = ctx.canvas.width = ctx.canvas.height = 64, middle = size / 2;
    ctx.lineJoin = "round";
    for (const [x, y] of [[0, -25], [25, 0], [0, 25], [-25, 0]]) ctx.lineTo(middle + x, middle + y);
    ctx.closePath();
    for (const [colour, width] of [["map-edge", 9], ["alert", 4.5]] as const) {
      ctx.strokeStyle = css(colour);
      ctx.lineWidth = width;
      ctx.stroke();
    }
    const picture = ctx.getImageData(0, 0, size, size);
    if (map.hasImage(alertSign)) map.updateImage(alertSign, picture);
    else map.addImage(alertSign, picture, { pixelRatio: 2 });
  }

  function colour() {
    const steady = css("steady"), edge = css("map-edge");
    const mark: ExpressionSpecification = ["case", ["get", "steady"], steady, ages()];
    map.setPaintProperty("sea", "background-color", css("map-sea"));
    map.setPaintProperty("world", "fill-color", css("map-land"));
    map.setPaintProperty("outline", "fill-color", mark);
    map.setPaintProperty("outline-edge", "line-color", edge);
    map.setPaintProperty("outline-line", "line-color", mark);
    map.setPaintProperty("cells", "fill-color", ages());
    map.setPaintProperty("cell-line", "line-color", ["match", ["get", "age"], 2, css("week-area"), ages()]);
    map.setPaintProperty("points", "circle-color", mark);
    map.setPaintProperty("points", "circle-stroke-color", rim());
    map.setPaintProperty("day", "circle-color", ["case", ["get", "steady"], edge, css("fire")]);
    map.setPaintProperty("day", "circle-stroke-color", ["case", ["get", "steady"], steady, edge]);
    map.setPaintProperty("here", "circle-color", css("here"));
    map.setPaintProperty("here", "circle-stroke-color", edge);
    map.setPaintProperty("chosen", "circle-stroke-color", css("map-line"));
    map.setPaintProperty("alert-line", "line-color", css("alert"));
    drawAlertSign();
    // Steady heat is a hollow ring, so it never looks like a new fire.
    map.setPaintProperty("marks", "circle-color", ["case", ["get", "steady"], edge, ages()]);
    map.setPaintProperty("marks", "circle-stroke-color", ["case", ["get", "steady"], steady, rim()]);
    map.setPaintProperty("marks", "circle-stroke-width", ["case", ["get", "steady"], 2.4, 1.2]);
  }
  colour();

  // Names are drawn as images, so no font files come from another host.
  const text = new Map<string, { name: string; size: number }>();
  function nameImage(id: string) {
    const label = text.get(id);
    if (!label) return;
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const sharp = 2, font = nameFont(label.size * sharp);
    ctx.font = font;
    ctx.canvas.width = Math.ceil(ctx.measureText(label.name).width) + 12;
    ctx.canvas.height = Math.ceil(label.size * sharp * 1.6);
    ctx.font = font;
    writeName(ctx, label.name, ctx.canvas.width / 2, ctx.canvas.height / 2, 6);
    const picture = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
    if (map.hasImage(id)) map.updateImage(id, picture);
    else map.addImage(id, picture, { pixelRatio: sharp });
  }
  map.on("styleimagemissing", ({ id }) => nameImage(id));

  let labels: Labels = { states: [], districts: [] };
  let nameKey = "";
  let scale = 1;
  /** Name the states far out, and the districts of the chosen state, or of every state close in. */
  function drawNames() {
    const zoom = map.getZoom();
    const [kind, code] = focus.split("-");
    const state = kind === "state" ? Number(code) : kind === "district"
      ? labels.districts.find(([id]) => id === Number(code))?.[4] : undefined;
    const showDistricts = zoom >= 7.4 ? "all" : state !== undefined && zoom >= 5.2 ? String(state) : "";
    // On a small map the names are smaller, so they leave room for the marks.
    const small = zoom < 3;
    const key = [showDistricts, zoom >= 7.4, zoom < landZoom, small].join();
    if (key === nameKey) return;
    nameKey = key;
    const features = [
      ...(zoom < landZoom || showDistricts === "all" ? [] : labels.states.filter(([id]) => String(id) !== showDistricts).map(([id, name, lng, lat], order) =>
        ({ id: `state-${id}${small ? "-small" : ""}`, name, lng, lat, order, size: small ? 11 : 13 }))),
      ...labels.districts.filter(([, , , , state]) => showDistricts === "all" || String(state) === showDistricts)
        .map(([id, name, lng, lat], order) => ({ id: `district-${id}`, name, lng, lat, order: 100 + order, size: 12.5 })),
    ];
    for (const { id, name, size } of features) text.set(id, { name: shortName(name), size: size * scale });
    (map.getSource("names") as GeoJSONSource).setData(collection(features.map(({ id, lng, lat, order }) =>
      shape({ type: "Point", coordinates: [lng, lat] }, { image: id, order }))));
  }

  /** A part of the drawn map did not come. */
  let broken = false;
  function redraw() {
    paint();
    if (broken) return startAgain();
    (map.getSource("base") as RasterTileSource).setTiles(tiles.tiles("base"));
    if (map.getSource("lines")) (map.getSource("lines") as RasterTileSource).setTiles(tiles.tiles("lines"));
    if (map.getSource("month")) (map.getSource("month") as RasterTileSource).setTiles(tiles.tiles("month"));
  }
  /** MapLibre stops with an error when it reloads a tile that never had a picture. New sources have no such tiles. */
  function startAgain() {
    broken = false;
    const order = map.getLayersOrder(), above = order[order.indexOf("base") + 1];
    map.removeLayer("base");
    map.removeSource("base");
    map.addSource("base", raster("base", 12));
    map.addLayer(baseLayer, above);
    if (map.getSource("month")) showMonth();
    showLines();
    showFocus();
  }

  /** The lines over a satellite picture. */
  function showLines() {
    if (map.getLayer("lines")) map.removeLayer("lines");
    if (map.getSource("lines")) map.removeSource("lines");
    if (!satellite) return;
    map.addSource("lines", raster("lines", 12));
    map.addLayer({ id: "lines", type: "raster", source: "lines", minzoom: satelliteZoom, paint: { "raster-fade-duration": 0, "raster-opacity": lineOpacity } }, "alert-area");
  }

  function setMonth(next?: MonthTiles) {
    tiles.setMonth(next);
    showMonth(Boolean(next));
  }
  function showMonth(shown = true) {
    if (map.getLayer("month")) map.removeLayer("month");
    if (map.getSource("month")) map.removeSource("month");
    if (shown) {
      map.addSource("month", raster("month", 14));
      map.addLayer({ id: "month", type: "raster", source: "month", paint: { "raster-fade-duration": 0 } }, "names");
    }
    if (focus) showFocus();
  }

  function showFocus() {
    if (map.getLayer("focus")) map.removeLayer("focus");
    if (map.getSource("focus")) map.removeSource("focus");
    if (!focus) return;
    map.addSource("focus", raster(focus, 7, 256));
    map.addLayer({ id: "focus", type: "raster", source: "focus", paint: { "raster-fade-duration": 0,
      "raster-opacity": ["interpolate", ["linear"], ["zoom"], 9, 1, 10.5, 0] } },
    map.getLayer("month") ? "names" : satellite ? "lines" : "alert-area");
  }

  const reach = (event: { originalEvent: Event }) => (event.originalEvent as PointerEvent).pointerType === "mouse" ? 6 : 16;
  const interactive = ["marks", "outline", "points"];
  function marksAt(x: number, y: number, distance: number) {
    const found = map.queryRenderedFeatures([[x - distance, y - distance], [x + distance, y + distance]], { layers: interactive })
      .filter(feature => feature.layer.id !== "marks" || map.getZoom() < closeZoom || !feature.properties.outlined);
    const near = new Map<string, number>();
    for (const feature of found) {
      const id = String(feature.properties.id);
      const point = map.project(feature.layer.id === "outline" ? [feature.properties.lon, feature.properties.lat]
        : (feature.geometry as GeoJSON.Point).coordinates as [number, number]);
      const away = Math.hypot(point.x - x, point.y - y);
      near.set(id, Math.min(away, near.get(id) ?? Infinity));
    }
    return [...near].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  }
  function alertAt(x: number, y: number, distance: number): number | undefined {
    return map.queryRenderedFeatures([[x - distance, y - distance], [x + distance, y + distance]],
      { layers: ["alert-signs", "alert-area"] })[0]?.properties.order;
  }
  function showCell(x: number, y: number, distance = 0) {
    const layers = ["cells", "cell-line"];
    let cell = map.queryRenderedFeatures([x, y], { layers })[0];
    if (!cell && distance) {
      const nearby = map.queryRenderedFeatures([[x - distance, y - distance], [x + distance, y + distance]], { layers });
      const away = ({ properties }: typeof cell) => {
        const middle = map.project([properties.lon, properties.lat]);
        return Math.hypot(x - middle.x, y - middle.y);
      };
      cell = nearby.sort((a, b) => away(a) - away(b))[0];
    }
    if (!cell) return false;
    const { count, lat, lon } = cell.properties;
    options.hover(`cell ${count}`, x, y, [lat, lon]);
    return true;
  }
  let hoverToken = 0, touch = false;
  surface.addEventListener("pointerdown", event => { touch = event.pointerType === "touch"; });
  const closeHover = () => { hoverToken++; options.hover(null, 0, 0); };
  map.on("movestart", closeHover);
  map.on("click", event => {
    closeHover();
    const { x, y } = event.point;
    const at = event.lngLat.toArray(), km = reach(event) * 40_075 * Math.cos(at[1] * Math.PI / 180) / (512 * 2 ** map.getZoom());
    const [group, ...others] = marksAt(x, y, reach(event));
    if (group) return options.mark(group, [group, ...others], at, km);
    const alert = alertAt(x, y, reach(event));
    if (alert !== undefined) return options.alert?.(alert);
    // Far out a press chooses the place, because an area is too small to hit.
    if (map.getZoom() >= fineCellZoom && showCell(x, y, touch ? 6 : 0)) return;
    void (async () => {
      if (await options.ground?.(at, km, map.getZoom() >= fineCellZoom)) return;
      const place = await india.placeAt(...at);
      if (place) options.place(place.state, place.district);
    })().catch(options.trouble);
  });
  if (matchMedia("(hover: hover)").matches) {
    map.on("mousemove", event => {
      if (map.isMoving()) return;
      const token = ++hoverToken;
      const { x, y } = event.point;
      const [group] = marksAt(x, y, 5);
      surface.style.cursor = "pointer";
      if (group) return options.hover(`group ${group}`, x, y);
      const alert = alertAt(x, y, 3);
      if (alert !== undefined) return options.hover(`alert ${alert}`, x, y);
      if (showCell(x, y)) return;
      void india.placeAt(event.lngLat.lng, event.lngLat.lat).then(place => {
        if (token !== hoverToken) return;
        surface.style.cursor = place ? "pointer" : "";
        const useDistrict = Boolean(focus) || map.getZoom() >= 7;
        options.hover(place && (useDistrict && place.district ? `district ${place.district}` : `state ${place.state}`), x, y);
      }).catch(() => {});
    });
    surface.addEventListener("mouseleave", closeHover);
  }
  map.on("zoom", drawNames);
  map.on("moveend", event => options.moved(Boolean((event as { originalEvent?: Event }).originalEvent)));
  map.on("error", event => {
    // The satellite control reports its own missing tiles.
    if ((event as { sourceId?: string }).sourceId?.startsWith("satellite")) return;
    broken = true;
    options.trouble();
  });

  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const duration = () => still.matches ? 0 : 700;
  return {
    map, closeZoom,
    parkOutline(park: Park, geometry: GeoJSON.GeoJSON) {
      const id = "counted-park", label = document.createElement("span");
      label.className = "map-park-name";
      label.textContent = park.name;
      const marker = new Marker({ element: label }).setLngLat(park.middle).addTo(map);
      label.setAttribute("aria-hidden", "true");
      map.addSource(id, { type: "geojson", data: geometry });
      map.addLayer({ id, type: "line", source: id, layout: { "line-join": "round" }, paint: {
        "line-color": css("map-line"), "line-width": 1.5, "line-dasharray": [3, 2],
      } }, "names");
      return {
        theme: () => map.setPaintProperty(id, "line-color", css("map-line")),
        remove() { marker.remove(); map.removeLayer(id); map.removeSource(id); },
      };
    },
    setLabels(next: Labels) { labels = next; nameKey = ""; drawNames(); },
    setTheme() {
      colour();
      redraw();
      for (const id of text.keys()) if (map.hasImage(id)) nameImage(id);
    },
    setLayers(next: { trees: boolean; districts: boolean }) {
      if (next.trees === trees && next.districts === districts) return;
      ({ trees, districts } = next);
      redraw();
    },
    /** Is tree cover on the map at this zoom? */
    treesShown: () => trees && map.getZoom() >= landZoom,
    /** Show the dots of a past month, or none. */
    setMonth,
    /** Ask again for the parts of the drawn map that did not come. */
    redraw,
    /** Put the lines back over a satellite picture. */
    setSatellite(shown: boolean) {
      if (shown === satellite) return;
      satellite = shown;
      showLines();
      showFocus();
    },
    /** Let the reader go further in while a picture shows more there. */
    setClosest(zoom = maxZoom) { map.setMaxZoom(zoom); },
    setMarks(marks: readonly Mark[], day: boolean) {
      const facts = ({ group, count, age }: Mark) => ({ id: group.id, state: group.state_lgd_code, district: group.district_lgd_code, count, age, steady: Boolean(group.steady),
        lon: group.lon, lat: group.lat, outlined: Boolean(outlineFor(group, day)) });
      (map.getSource("marks") as GeoJSONSource).setData(collection(marks.map(mark => {
        const { group } = mark;
        const { lon = group.lon, lat = group.lat } = day ? group.day ?? {} : {};
        return shape({ type: "Point", coordinates: [lon, lat] }, facts(mark));
      })));
      (map.getSource("outlines") as GeoJSONSource).setData(collection(marks.flatMap(mark => {
        const outline = outlineFor(mark.group, day);
        return outline ? [shape({ type: "MultiPolygon", coordinates: outline }, facts(mark))] : [];
      })));
    },
    setPoints(points: readonly HotspotFeature[], groupOf: (id: string) => FireGroup | undefined, age: (date: string) => 0 | 1 | 2) {
      (map.getSource("points") as GeoJSONSource).setData(collection(points.map(({ geometry, properties }) => {
        const group = groupOf(properties.hotspot_id);
        return shape(geometry, { id: group?.id ?? "", age: age(properties.observed_at), steady: Boolean(group?.steady), outlined: Boolean(group?.outline) });
      })));
    },
    /** Show the areas with hotspots on other land, or none. */
    setCells(cells: readonly Cell[]) {
      (map.getSource("cells") as GeoJSONSource).setData(collection(cells.map(({ ring, count, age, middle: [lat, lon] }) =>
        shape({ type: "Polygon", coordinates: [ring] }, { count, age, lat, lon }))));
    },
    /** Show one day on its own, with the day before it faded. Without a day, the usual marks come back. */
    setDay(points?: readonly PlaybackPoint[], before: readonly PlaybackPoint[] = [], steady: (id: string) => boolean = () => false) {
      const dots = (list: readonly PlaybackPoint[], faded: boolean) => list.flatMap(({ geometry, properties }) => geometry
        ? [shape(geometry, { before: faded, steady: steady(properties.hotspot_id) })] : []);
      (map.getSource("day") as GeoJSONSource).setData(collection([...dots(before, true), ...dots(points ?? [], false)]));
      for (const id of [...interactive, "outline-edge", "outline-line", "chosen"]) {
        map.setLayoutProperty(id, "visibility", points ? "none" : "visible");
      }
    },
    /** Mark where the person is. */
    setHere(spot?: readonly [lng: number, lat: number]) {
      (map.getSource("here") as GeoJSONSource).setData(collection(spot ? [shape({ type: "Point", coordinates: [...spot] })] : []));
    },
    labelMarker(element: HTMLElement) {
      return new Marker({ element, anchor: "bottom", offset: [0, -5] });
    },
    /** Draw the shapes of the official alerts, in the order of the list. */
    setAlerts(areas: readonly (readonly Position[][][])[]) {
      const drawn = areas.flatMap((shapes, order) => shapes.map(coordinates => ({ coordinates, order })));
      (map.getSource("alerts") as GeoJSONSource).setData(collection(drawn.map(({ coordinates, order }) =>
        shape({ type: "Polygon", coordinates }, { order }))));
      (map.getSource("alert-signs") as GeoJSONSource).setData(collection(drawn.map(({ coordinates: [ring], order }) => {
        const [west, south, east, north] = boundsOf(ring);
        return shape({ type: "Point", coordinates: [(west + east) / 2, (south + north) / 2] }, { order });
      })));
    },
    placeAt: (lng: number, lat: number) => india.placeAt(lng, lat),
    /** Draw names and marks larger, to read from across a room. */
    setScale(next: number) {
      if (next === scale) return;
      scale = next;
      map.setPaintProperty("marks", "circle-radius", markSize(scale));
      map.setLayoutProperty("alert-signs", "icon-size", signSize(scale));
      for (const id of text.keys()) if (map.hasImage(id)) map.removeImage(id);
      text.clear();
      nameKey = "";
      drawNames();
    },
    highlight(place?: Place) {
      map.setFilter("chosen", ["==", ["get", place?.state_lgd_code ? "district" : "state"], place?.lgd_code ?? ""]);
    },
    choose(group = "") {
      map.setFilter("chosen", ["==", ["get", "id"], group]);
    },
    setFocus(next: string) {
      if (next === focus) return;
      focus = next;
      nameKey = "";
      showFocus();
      drawNames();
    },
    fit([west, south, east, north]: Bounds, instant = false, room = padding()) {
      map.fitBounds([[west, south], [east, north]], { padding: room, maxZoom: 12.5, duration: instant ? 0 : duration() });
    },
    /** Go back to a view the reader chose by hand. */
    jump({ lng, lat, zoom }: { lng: number; lat: number; zoom: number }) { map.jumpTo({ center: [lng, lat], zoom }); },
    zoom(step: 1 | -1) { map.zoomTo(map.getZoom() + step, { duration: duration() / 2 }); },
  };
}

export type FireMapCanvas = Awaited<ReturnType<typeof makeMap>>;
