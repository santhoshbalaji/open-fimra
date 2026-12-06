import maplibregl, { type GeoJSONSource, type ImageSource } from "maplibre-gl";
import mapCss from "maplibre-gl/dist/maplibre-gl.css?url";
import type { FeatureCollection } from "geojson";
import tokens from "../../../../../docs/design-system/tokens.json";
import { asset } from "../paths";
import { dossierCopy as c } from "./copy";
import type { Outline } from "./data";
import { reliefCorners, type Bounds } from "./outline";

export const mapStyles = new Promise<void>((resolve, reject) => {
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = mapCss;
  stylesheet.onload = () => resolve();
  stylesheet.onerror = () => reject(new Error("Map stylesheet unavailable"));
  document.head.append(stylesheet);
});

const features = (current: Outline, previous: Outline[]): FeatureCollection => ({
  type: "FeatureCollection",
  features: [...previous, current].map((geometry, index) => ({
    type: "Feature", properties: { earlier: index < previous.length }, geometry,
  })),
});

export function createOutlineMap(container: HTMLElement, bounds: Bounds, shape: Outline, previous: Outline[]) {
  const preference = matchMedia("(prefers-color-scheme: dark)");
  const theme = () => (document.documentElement.dataset.theme ?? (preference.matches ? "dark" : "light")) === "dark" ? "dark" : "light";
  const palette = () => tokens.map[theme()];
  const color = (key: string) => getComputedStyle(container).getPropertyValue(key).trim();
  const reliefUrl = () => asset(`fire-map/etopo-${theme()}.webp`);
  const map = new maplibregl.Map({
    container, bounds, fitBoundsOptions: { padding: 56, duration: 0, maxZoom: 12 },
    dragRotate: false, pitchWithRotate: false, scrollZoom: false, touchPitch: false,
    renderWorldCopies: false, localIdeographFontFamily: false, attributionControl: false,
    locale: { "Map.Title": "Interactive locator map", "NavigationControl.ZoomIn": c.zoomIn, "NavigationControl.ZoomOut": c.zoomOut },
    style: {
      version: 8,
      sources: {
        relief: { type: "image", url: reliefUrl(), coordinates: reliefCorners },
        physical: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
        outlines: { type: "geojson", data: features(shape, previous) },
      },
      layers: [
        { id: "ground", type: "background", paint: { "background-color": palette().canvas } },
        { id: "land", type: "fill", source: "physical", filter: ["==", ["get", "layer"], "land"], paint: { "fill-color": palette().land } },
        { id: "relief", type: "raster", source: "relief", paint: { "raster-opacity": .8, "raster-fade-duration": 0 } },
        { id: "lakes", type: "fill", source: "physical", filter: ["==", ["get", "layer"], "lakes"], paint: { "fill-color": palette().water } },
        { id: "coast", type: "line", source: "physical", filter: ["==", ["get", "layer"], "land"],
          paint: { "line-color": palette().coastline, "line-width": 1 } },
        { id: "rivers", type: "line", source: "physical", filter: ["==", ["get", "layer"], "rivers"],
          paint: { "line-color": palette().river, "line-width": 1 } },
        { id: "pixels", type: "fill", source: "outlines", paint: {
          "fill-color": ["case", ["get", "earlier"], color("--fire-ramp-3"), color("--fire-ramp-4")],
          "fill-opacity": ["case", ["get", "earlier"], .12, .27],
        } },
        { id: "earlier", type: "line", source: "outlines", filter: ["==", ["get", "earlier"], true],
          paint: { "line-color": color("--fire-ramp-3"), "line-width": 1.5, "line-dasharray": [3, 2] } },
        { id: "outline", type: "line", source: "outlines", filter: ["==", ["get", "earlier"], false],
          paint: { "line-color": color("--fire-ramp-4"), "line-width": 2 } },
      ],
    },
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }));
  map.addControl(new maplibregl.ScaleControl());
  const ready = new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Locator map timed out")), 10_000);
    map.once("load", () => { clearTimeout(timer); resolve(); });
    map.once("remove", () => { clearTimeout(timer); reject(new Error("Map removed")); });
  });
  let destroyed = false;
  function changeTheme() {
    if (!map.loaded()) return;
    map.getSource<ImageSource>("relief")?.updateImage({ url: reliefUrl() });
    map.setPaintProperty("ground", "background-color", palette().canvas);
    map.setPaintProperty("land", "fill-color", palette().land);
    map.setPaintProperty("lakes", "fill-color", palette().water);
    map.setPaintProperty("coast", "line-color", palette().coastline);
    map.setPaintProperty("rivers", "line-color", palette().river);
  }
  const observer = new MutationObserver(changeTheme);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  preference.addEventListener("change", changeTheme);

  void ready.then(async () => {
    const response = await fetch(asset("fire-map/physical.json"), { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return;
    const data: FeatureCollection = await response.json();
    if (!destroyed) map.getSource<GeoJSONSource>("physical")?.setData(data);
  }).catch(() => { /* The bundled relief remains available without vector data. */ });

  return {
    ready,
    update(current: Outline, earlier: Outline[]) {
      void ready.then(() => map.getSource<GeoJSONSource>("outlines")?.setData(features(current, earlier)), () => {});
    },
    destroy() {
      destroyed = true;
      observer.disconnect();
      preference.removeEventListener("change", changeTheme);
      map.remove();
    },
  };
}
