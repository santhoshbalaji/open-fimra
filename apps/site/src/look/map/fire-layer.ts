import type { Feature, FeatureCollection, Position } from "geojson";
import type { ExpressionSpecification, GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { Outline } from "../../lib/dossier/data";
import { css, onTheme } from "./colours";
import { keyItem, type Mark } from "./view";

type Age = Mark["age"];
type Pixel = { outline: Outline; age: Age };
type Spot = { at: Position; age: Age };

export interface FireDrawing {
  main: readonly Pixel[];
  earlier: readonly Pixel[];
  nearby: readonly Spot[];
  otherOutlines?: readonly Pixel[];
  point?: Position;
  age: Age;
  heat: boolean;
}

const names = ["fire", "fire-days", "fire-week", "past"];
const layers = ["fire-near-line", "fire-near-point", "fire-earlier", "fire-fill", "fire-edge", "fire-line", "fire-location"];

export function fireLayer(map: MapLibreMap) {
  const id = "fire-passes";
  const collection = (features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features });
  map.addSource(id, { type: "geojson", data: collection([]) });
  const source = map.getSource(id) as GeoJSONSource;
  const only = (kind: string): ExpressionSpecification => ["==", ["get", "kind"], kind];
  map.addLayer({ id: "fire-near-line", type: "line", source: id, filter: only("near-outline"),
    paint: { "line-width": 1.5, "line-opacity": .64, "line-dasharray": [2, 2] } }, "here");
  map.addLayer({ id: "fire-near-point", type: "circle", source: id, filter: only("near-point"),
    paint: { "circle-radius": 3, "circle-stroke-width": 1, "circle-opacity": .35, "circle-stroke-opacity": .55 } }, "here");
  map.addLayer({ id: "fire-earlier", type: "line", source: id, filter: only("earlier"),
    paint: { "line-width": 1.5, "line-opacity": .62 } }, "here");
  map.addLayer({ id: "fire-fill", type: "fill", source: id, filter: only("main"),
    paint: { "fill-opacity": .28 } }, "here");
  map.addLayer({ id: "fire-edge", type: "line", source: id, filter: only("main"),
    layout: { "line-join": "round" }, paint: { "line-width": 5 } }, "here");
  map.addLayer({ id: "fire-line", type: "line", source: id, filter: only("main"),
    layout: { "line-join": "round" }, paint: { "line-width": 2.5 } }, "here");
  map.addLayer({ id: "fire-location", type: "circle", source: id, filter: only("location"),
    paint: { "circle-radius": 5, "circle-stroke-width": 2 } }, "here");

  function colour() {
    const age: ExpressionSpecification = ["case", ["get", "heat"], css("steady"), ["match", ["get", "age"],
      0, css(names[0]), 1, css(names[1]), 2, css(names[2]), css(names[3])]];
    map.setPaintProperty("fire-edge", "line-color", css("map-edge"));
    for (const line of ["fire-near-line", "fire-earlier", "fire-line"]) map.setPaintProperty(line, "line-color", age);
    map.setPaintProperty("fire-fill", "fill-color", age);
    for (const point of ["fire-near-point", "fire-location"]) {
      map.setPaintProperty(point, "circle-color", age);
      map.setPaintProperty(point, "circle-stroke-color", point === "fire-location" ? css("map-edge") : age);
    }
  }
  colour();
  onTheme(colour);

  return {
    show(drawing?: FireDrawing) {
      const pixels = (items: readonly Pixel[], kind: string, heat = false): Feature[] =>
        items.map(({ outline: geometry, age }) => ({ type: "Feature", geometry, properties: { kind, age, heat } }));
      const point = (at: Position, age: Age, kind: string, heat = false): Feature =>
        ({ type: "Feature", geometry: { type: "Point", coordinates: at }, properties: { kind, age, heat } });
      source.setData(collection(drawing ? [
        ...pixels(drawing.main, "main", drawing.heat), ...pixels(drawing.earlier, "earlier", drawing.heat),
        ...pixels(drawing.otherOutlines ?? [], "near-outline"),
        ...drawing.nearby.map(({ at, age }) => point(at, age, "near-point")),
        ...(drawing.point ? [point(drawing.point, drawing.age, "location", drawing.heat)] : []),
      ] : []));
      for (const layer of layers) map.setLayoutProperty(layer, "visibility", drawing ? "visible" : "none");
    },
  };
}

export function fireKey(key: HTMLElement, drawing: FireDrawing, official: boolean, here: boolean, trees: boolean) {
  const label = ["last 24 hours", "1–3 days", "3–7 days", "earlier"][drawing.age];
  const main = keyItem(`pixel selected ${["day", "days", "week", "past"][drawing.age]}`,
    drawing.heat ? "Steady heat" : `This fire, ${label}`);
  const parts = [main];
  const earlier = drawing.earlier[0];
  if (earlier) {
    const item = keyItem("pixel earlier", "Earlier passes");
    item.querySelector("i")!.style.setProperty("--pass-colour", `var(--look-${drawing.heat ? "steady" : names[earlier.age]})`);
    parts.push(item);
  }
  if (drawing.nearby.length || drawing.otherOutlines?.length) parts.push(keyItem("pixel nearby", "Other heat nearby"));
  if (official) {
    const item = keyItem("alert", "Official pre-fire alert");
    item.dataset.official = "";
    parts.push(item);
  }
  if (trees) parts.push(keyItem("trees", "Tree cover"));
  if (here) parts.push(keyItem("here", "You"));
  if (drawing.main.length || drawing.earlier.length || drawing.otherOutlines?.length) {
    const note = document.createElement("span");
    note.className = "several";
    note.textContent = "Outlines show satellite pixels, not the size of the fire";
    parts.push(note);
  }
  key.replaceChildren(...parts);
}
