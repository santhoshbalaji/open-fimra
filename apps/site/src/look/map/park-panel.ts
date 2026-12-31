import { isMonth } from "../../lib/fire-map/months";
import type { GeoJSON } from "geojson";
import { parkCounts, parkSeason, parkSeasons, seasonKey, seasonName, type Park, type ParkCatalogue } from "../../lib/fire-map/parks";
import type { Areas } from "../../lib/portal/areas";
import { ask } from "../again";
import { drawBig } from "../draw";
import { saveParkButton } from "../my-places";
import { parkChart, parkColumns, parkHistoryRows, showHistory } from "../park-history";
import { caution, parkAreaNote, parkDetail, parkHref, parkNumber, prepareParkLinks, zeroParkWords } from "../park-words";
import { mapHref } from "../number-links";
import type { Part } from "./panel";
import markup from "./park-content.html?raw";
import "./park-panel.css";

export function parkPanel(part: Part, choose: (key: string) => void) {
  const panel = part("park-panel");
  panel.insertAdjacentHTML("beforeend", markup);
  part("park-caution").textContent = caution;
  part("park-area-note").textContent = parkAreaNote;
  const pending = part("park-pending"), content = part("park-readout");
  const readout = (name: string) => part(`park-${name}`);
  const empty = readout("empty"), next = readout("next"), chart = readout("chart"), fold = readout("fold");
  const saved = part<HTMLButtonElement>("save");
  let last: Park | undefined;
  readout("history").addEventListener("click", event => {
    const anchor = (event.target as Element).closest<HTMLAnchorElement>("a");
    if (!anchor || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    choose(new URL(anchor.href).searchParams.get("window") ?? "24h");
  });
  next.onclick = () => choose("7d");

  return async function show(catalogue: ParkCatalogue, park: Park, areas: Areas, window: string, current: () => boolean,
    shape: (geometry: GeoJSON) => void) {
    const index = catalogue.index;
    panel.hidden = false;
    readout("kind").hidden = false;
    readout("kind").textContent = parkDetail(park, areas.index.states);
    saveParkButton(saved, park, part("save-status"));
    part<HTMLAnchorElement>("page").href = parkHref(park.slug, window);
    part("page").hidden = false;
    if (last !== park) fold.querySelector("details")!.open = false;
    last = park;
    pending.hidden = false;
    content.hidden = chart.hidden = fold.hidden = true;
    const retry = panel.querySelector<HTMLElement>('[data-again="park-map"]')!;
    retry.hidden = true;
    await ask(panel, "park-map", async () => {
      try {
        const [numbers] = await Promise.all([catalogue.read(park), prepareParkLinks()]);
        if (!current()) return;
        part<HTMLAnchorElement>("page").href = parkHref(park.slug, window);
        const [inside, around, other] = parkCounts(index, numbers, window);
        drawBig(readout("inside"), parkNumber(inside));
        drawBig(readout("around"), parkNumber(around));
        readout("unit").textContent = `${inside === 1 ? "hotspot" : "hotspots"} inside ${park.name}`;
        empty.hidden = inside !== 0 || around !== 0;
        next.hidden = window !== "24h";
        readout("zero").textContent = zeroParkWords(index, window);
        readout("other").hidden = other === null;
        readout("other").textContent = `About ${parkNumber(other)} hotspots on other land`;
        content.hidden = false;
        if (window === "season" || isMonth(window) || parkSeason(window)) parkChart(chart, index, numbers, window, `Inside ${park.name}`);
        const past = parkSeasons(index).filter(year => year !== index.current_season && year !== parkSeason(window)).slice(0, 2);
        readout("preview").textContent = past.map(year =>
          `${seasonName(year)}${year === 2023 ? " part season" : ""}: ${parkNumber(parkCounts(index, numbers, seasonKey(year))[0])}`).join(" · ");
        showHistory(readout("history"), parkColumns, parkHistoryRows(index, numbers, key => mapHref({ park: park.slug, window: key })));
        fold.hidden = false;
        shape(numbers.counted_area);
        return panel;
      } catch (error) {
        if (current()) throw error;
      } finally {
        if (current()) pending.hidden = true;
      }
    });
  };
}
