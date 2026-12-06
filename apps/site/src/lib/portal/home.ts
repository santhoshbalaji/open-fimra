import { dossierEnabled } from "../fire-map/config";
import placement from "../../assets/fire-map/etopo-placement.json";
import { showTrackedFires } from "../../components/fires/tracked-fires";
import { hour, initialDataBytes, pagePublication, type HotspotFeature } from "../fire-map/publication";
import { formatCount } from "../numbers";
import { displayPlace, pageAreas, placeHref, preparePlaceLinks } from "./areas";
import { dailySeries, dailyTrend, drawSeasonChart, matchedComparison, orderedSeasons, seasonLabel } from "./charts";
import { graphic, tableFallback } from "./dom";
import { loadPanel, publishCutoff } from "./panels";
import { fillKpi, fillRankedList } from "./tiles";

const mercator = (latitude: number) => Math.asinh(Math.tan(latitude * Math.PI / 180));
const [[west, north], [east], [, south]] = placement;
const mapSize = 680;
const hourLabel = new Intl.DateTimeFormat("en-IN", { timeStyle: "short", timeZone: "Asia/Kolkata", hourCycle: "h23" });
const project = ([lon, lat]: number[]) => [
  (lon - west) / (east - west) * mapSize,
  (mercator(north) - mercator(lat)) / (mercator(north) - mercator(south)) * mapSize,
];

function showOverview(board: HTMLElement, points: HotspotFeature[]) {
  const symbols = board.querySelector("[data-overview-symbols]")!;
  const bins = new Map<string, { x: number; y: number; count: number }>();
  const states = new Map<string, number>();
  for (const { geometry, properties } of points) {
    const [x, y] = project(geometry.coordinates);
    const key = `${Math.floor(x / 10)},${Math.floor(y / 10)}`;
    const cell = bins.get(key) ?? { x: 0, y: 0, count: 0 };
    cell.x += x;
    cell.y += y;
    cell.count++;
    bins.set(key, cell);
    const state = properties.state ? displayPlace(properties.state) : "Without a state assignment";
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  symbols.replaceChildren();
  for (const { x, y, count } of [...bins.values()].sort((a, b) => b.count - a.count)) {
    const band = count >= 20 ? 4 : count >= 10 ? 3 : count >= 4 ? 2 : 1;
    symbols.append(graphic("circle", { cx: (x / count).toFixed(1), cy: (y / count).toFixed(1),
      r: [0, 3.5, 5.5, 8, 11][band], "data-band": band }));
  }
  const fallback = board.querySelector("[data-overview-table]")!;
  fallback.replaceChildren(tableFallback("Hotspots on the map by state or union territory", ["Place", "Hotspots"],
    [...states].sort((a, b) => b[1] - a[1]).map(([name, count]) => [name, formatCount(count)])));
}

function hourlyTrend(points: HotspotFeature[], cutoff: number) {
  const hourly = Array<number>(24).fill(0);
  for (const { properties } of points) {
    const age = Math.floor((cutoff - Date.parse(properties.observed_at)) / hour);
    if (age >= 0 && age < 24) hourly[23 - age]++;
  }
  const bins = hourly.map((count, index): [string, number] => [
    `${hourLabel.format(cutoff - (24 - index) * hour)}–${hourLabel.format(cutoff - (23 - index) * hour)} IST`, count,
  ]);
  const peak = bins.reduce((highest, bin) => bin[1] > highest[1] ? bin : highest);
  return { bins, caption: peak[1] ? `Hourly, last 24 h · peak ${formatCount(peak[1])}, ${peak[0]}` : "Hourly, last 24 h · no hotspots" };
}

export function situationBoard(board: HTMLElement, endpoint: string) {
  const areas = () => pageAreas(endpoint);
  const seasons = () => areas().then(data => data.seasons()).then(orderedSeasons);
  const links = preparePlaceLinks();
  const data = areas().then(data => publishCutoff(board, data.index.as_of));
  void data.catch(() => { /* Panels give each failed request its own retry. */ });
  const observations = () => pagePublication(endpoint).then(version =>
    version.snapshot.map_budget.points_24h_gzip_bytes <= initialDataBytes ? version.dayPoints("points") : null);
  void loadPanel(board, "overview", async content => {
    const points = await observations();
    const note = content.querySelector<HTMLElement>("[data-overview-status]")!;
    note.textContent = points === null ? "Open Fire Map to explore this snapshot."
      : points.length === 0 ? "No tree-cover hotspots were recorded in this snapshot." : "";
    note.hidden = !note.textContent;
    if (points) return showOverview(board, points);
  });
  void loadPanel(board, "figures", async content => {
    const publication = await areas();
    const india = await publication.india();
    const tiles = [...content.querySelectorAll(".kpi-tile")];
    fillKpi(tiles[0], india.periods.last_24h.map_detections, "Published satellite observations");
    fillKpi(tiles[1], india.periods.last_7d.map_detections, "Published satellite observations", {
      bins: dailyTrend(dailySeries(india, publication), publication.index.as_of),
      caption: "Daily counts for recent IST calendar dates",
    });
    fillKpi(tiles[2], india.periods.season_to_date.map_detections,
      `${seasonLabel(publication.index.current_season)} fire season · all published sensors`);
    void observations().then(points => {
      if (!points) return;
      fillKpi(tiles[0], india.periods.last_24h.map_detections, undefined, hourlyTrend(points, Date.parse(publication.index.as_of)));
    }).catch(() => { /* The 24-hour total is still published. */ });
    void seasons().then(([season]) => {
      const { value, scope } = matchedComparison(season);
      fillKpi(tiles[3], value, scope);
    }).catch(() => fillKpi(tiles[3], "—", "The matched comparison could not be loaded."));
  });
  void loadPanel(board, "curve", async content => {
    const [published, collection] = await Promise.all([areas(), seasons()]);
    drawSeasonChart(content, collection.map(national => ({ national, bins: national })), published);
  });
  void loadPanel(board, "ranks", async content => {
    const published = await areas();
    const india = await published.india();
    const states = new Map(published.index.states.map(place => [place.lgd_code, place]));
    await links;
    fillRankedList(content, (india.top_areas?.last_7d ?? []).slice(0, 5).flatMap(([code, count]) => {
      const place = states.get(code);
      return place ? [{ label: displayPlace(place.name), href: placeHref(place), count }] : [];
    }));
  });
  if (dossierEnabled) void showTrackedFires(board, endpoint);
}
