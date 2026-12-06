import type { ExpressionSpecification, Map as MapLibreMap } from "maplibre-gl";
import type { MapTheme } from "../map-symbols";
import { openTileArchive } from "./pmtiles";
import { recurrenceCoverageLabel, type PublishedVersion } from "./publication";
import { recurrenceColours } from "./recurrence-colours";

export function bindRecurrence(root: HTMLElement, map: MapLibreMap, toggle: HTMLInputElement, theme: () => MapTheme) {
  const panel = root.querySelector<HTMLElement>("[data-recurrence-map-panel]")!;
  const metric = panel.querySelector<HTMLSelectElement>("select")!;
  const status = panel.querySelector<HTMLElement>("[data-recurrence-map-status]")!;
  const key = panel.querySelectorAll<HTMLLIElement>("[data-recurrence-key] li");
  const zoomHint = panel.querySelector<HTMLElement>("[data-recurrence-map-zoom]")!;
  const centre = panel.querySelector<HTMLElement>("[data-recurrence-map-cell]")!;
  const layer = "recurrence";
  let url: string | null = null;
  let minZoom = 5;
  let request = 0;
  let seasonCount: number | undefined;

  function colours(): ExpressionSpecification {
    const [empty, ...steps] = recurrenceColours;
    const mode = theme();
    return ["step", ["get", metric.value], empty[mode], ...steps.flatMap(step => [step.min, step[mode]])];
  }
  function render() {
    if (map.getLayer(layer)) {
      map.setPaintProperty(layer, "fill-color", colours());
      map.setLayoutProperty(layer, "visibility", toggle.checked ? "visible" : "none");
    }
    zoomHint.hidden = !url || map.getZoom() >= minZoom;
  }
  function renderKey() {
    const maximum = metric.value === "seasons" ? seasonCount : undefined;
    key.forEach((item, index) => {
      const { min, label } = recurrenceColours[index];
      item.hidden = maximum !== undefined && min > maximum;
      const end = Math.min(maximum ?? Infinity, (recurrenceColours[index + 1]?.min ?? Infinity) - 1);
      item.lastElementChild!.textContent = maximum === undefined ? label : end > min ? `${min}–${end}` : String(min);
    });
  }
  function clearGrid() {
    if (map.getLayer(layer)) map.removeLayer(layer);
    if (map.getSource(layer)) map.removeSource(layer);
    url = null;
    centre.hidden = true;
  }
  function showCentre() {
    if (!toggle.checked || !url || map.getZoom() < minZoom) {
      centre.hidden = true;
      return;
    }
    const [cell] = map.queryRenderedFeatures(map.project(map.getCenter()), { layers: [layer] });
    centre.textContent = cell
      ? `Map centre · ${cell.properties.seasons} fire seasons · ${cell.properties.years} calendar years`
      : "Map centre · No eligible detections shown";
    centre.hidden = false;
  }
  metric.addEventListener("change", () => {
    renderKey();
    render();
  });
  map.on("zoomend", render);
  map.on("idle", showCentre);

  async function sync(version: PublishedVersion) {
    const token = ++request;
    panel.hidden = !toggle.checked;
    render();
    if (!toggle.checked) return;
    try {
      const data = await version.recurrence();
      if (token !== request) return;
      if (url !== data.tiles) {
        clearGrid();
        if (data.tiles) {
          const [{ TileType }, header] = await Promise.all([import("pmtiles"), openTileArchive(data.tiles)]);
          if (token !== request) return;
          if (header.tileType !== TileType.Mvt) throw new Error("Invalid recurrence vector tiles");
          minZoom = header.minZoom;
          map.addSource(layer, { type: "vector", url: `pmtiles://${data.tiles}` });
          map.addLayer({ id: layer, type: "fill", source: layer, "source-layer": layer, minzoom: minZoom,
            paint: { "fill-color": colours(), "fill-antialias": false } }, "hotspots");
          url = data.tiles;
        }
      }
      const { coverage } = data.index;
      seasonCount = coverage.seasons?.length;
      status.textContent = recurrenceCoverageLabel(coverage) +
        (coverage.first_year !== null && !url ? " No eligible detections in the loaded archive." : "");
      renderKey();
      render();
    } catch {
      if (token === request) {
        clearGrid();
        zoomHint.hidden = true;
        status.textContent = "Detection recurrence data is unavailable.";
      }
    }
  }

  return { sync, render };
}
