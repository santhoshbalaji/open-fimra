import type { ExpressionSpecification, Map as MapLibreMap } from "maplibre-gl";
import { outlookColours, outlookDate, outlookExpiry, outlookRun, forecastDays, type AvailableOutlook } from "./outlook";
import { openTileArchive } from "./pmtiles";
import type { PublishedVersion } from "./publication";

export function bindOutlook(root: HTMLElement, map: MapLibreMap, toggle: HTMLInputElement) {
  const panel = root.querySelector<HTMLElement>("[data-outlook-panel]")!;
  const facts = panel.querySelector<HTMLElement>("[data-outlook-facts]")!;
  const day = panel.querySelector<HTMLSelectElement>("select")!;
  const status = panel.querySelector<HTMLElement>("[data-outlook-status]")!;
  const credit = panel.querySelector<HTMLAnchorElement>("[data-outlook-credit]")!;
  const terms = panel.querySelector<HTMLAnchorElement>("[data-outlook-terms]")!;
  const layer = "fire-weather-outlook";
  const [low, ...higher] = outlookColours;
  const colours: ExpressionSpecification = ["match", ["get", "class"], 0, low,
    ...higher.flatMap((colour, category) => [category + 1, colour]), "transparent"];
  let displayed: string | undefined;
  let request = 0;
  let expiry: ReturnType<typeof setTimeout>;
  let active: PublishedVersion;
  let index: AvailableOutlook;

  function clearGrid() {
    if (map.getLayer(layer)) map.removeLayer(layer);
    if (map.getSource(layer)) map.removeSource(layer);
    displayed = undefined;
  }

  async function draw(token: number) {
    const url = index.days.find(item => item.valid_at === day.value)?.tiles;
    if (url === displayed && url) return;
    clearGrid();
    if (!url) throw new Error("Outlook day unavailable");
    const [{ TileType }, header] = await Promise.all([import("pmtiles"), openTileArchive(url)]);
    if (token !== request || !toggle.checked) return;
    if (header.tileType !== TileType.Mvt) throw new Error("Invalid outlook tiles");
    map.addSource(layer, { type: "vector", url: `pmtiles://${url}` });
    map.addLayer({
      id: layer, type: "fill", source: layer, "source-layer": "fwi", minzoom: header.minZoom,
      paint: { "fill-color": colours, "fill-opacity": .76, "fill-antialias": false },
    }, "hotspots");
    displayed = url;
  }

  async function sync(version: PublishedVersion) {
    active = version;
    const token = ++request;
    clearTimeout(expiry);
    panel.hidden = !toggle.checked;
    if (!toggle.checked) {
      clearGrid();
      return;
    }
    try {
      const outlook = await version.outlook();
      if (token !== request) return;
      const days = outlook ? forecastDays(outlook) : [];
      if (!outlook || !days.length) throw new Error("Outlook unavailable");
      index = outlook;
      const selected = day.value;
      day.replaceChildren(...days.map(({ valid_at }) => new Option(outlookDate(valid_at), valid_at)));
      if (days.some(item => item.valid_at === selected)) day.value = selected;
      status.textContent = outlookRun(index);
      credit.textContent = index.attribution.credit;
      credit.href = index.attribution.url;
      terms.textContent = index.attribution.terms;
      terms.href = index.attribution.license_url;
      facts.hidden = false;
      expiry = setTimeout(() => void sync(active), outlookExpiry(index));
      await draw(token);
    } catch {
      if (token !== request) return;
      facts.hidden = true;
      status.textContent = "Outlook unavailable";
      clearGrid();
    }
  }

  day.addEventListener("change", () => void sync(active));
  return { sync };
}
