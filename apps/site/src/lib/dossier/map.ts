import maplibregl from "maplibre-gl";
import mapCss from "maplibre-gl/dist/maplibre-gl.css?url";
import type { Outline } from "./data";
import type { Bounds } from "./outline";
import { dossierCopy as c } from "./copy";

export const mapStyles = new Promise<void>((resolve, reject) => {
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = mapCss;
  stylesheet.onload = () => resolve();
  stylesheet.onerror = () => reject(new Error("Map stylesheet unavailable"));
  document.head.append(stylesheet);
});

export function createOutlineMap(container: HTMLElement, bounds: Bounds, shape: Outline) {
  const theme = getComputedStyle(container);
  const color = (key: string) => theme.getPropertyValue(key).trim();
  const feature = (geometry: Outline) => ({ type: "Feature" as const, properties: {}, geometry });
  const map = new maplibregl.Map({
    container, bounds, fitBoundsOptions: { padding: 36, duration: 0, maxZoom: 16 },
    dragRotate: false, pitchWithRotate: false, scrollZoom: false, touchPitch: false,
    localIdeographFontFamily: false, attributionControl: false,
    locale: { "Map.Title": c.map, "NavigationControl.ZoomIn": c.zoomIn, "NavigationControl.ZoomOut": c.zoomOut },
    style: {
      version: 8,
      sources: { outline: { type: "geojson", data: feature(shape) } },
      layers: [
        { id: "ground", type: "background", paint: { "background-color": color("--site-canvas") } },
        { id: "fill", type: "fill", source: "outline", paint: { "fill-color": color("--site-accent"), "fill-opacity": 0.22 } },
        { id: "edge", type: "line", source: "outline", paint: { "line-color": color("--site-accent"), "line-width": 2 } },
      ],
    },
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }));
  map.addControl(new maplibregl.ScaleControl());
  const ready = new Promise<void>((resolve, reject) => {
    map.once("load", () => resolve());
    map.once("error", reject);
    map.once("remove", () => reject(new Error("Map removed")));
  });
  return {
    ready,
    update(outline: Outline) {
      void ready.then(() => map.getSource<maplibregl.GeoJSONSource>("outline")?.setData(feature(outline)), () => {});
    },
    destroy: () => map.remove(),
  };
}
