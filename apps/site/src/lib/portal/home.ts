import placement from "../../assets/fire-map/etopo-placement.json";
import { hour, initialDataBytes, pagePublication, type HotspotFeature } from "../fire-map/publication";
import { formatCount } from "../numbers";
import { snapshotLabel } from "../timestamps";
import { type Areas, type Period, type Place, type RankedCount, collect, pageAreas, periods, placeHref, preparePlaceLinks } from "./areas";
import { dailySeries, dailyTrend, kpi, matchedDays, orderedSeasons, seasonCurve } from "./charts";
import { element, graphic, link, table, tableFallback } from "./dom";

const mercator = (latitude: number) => Math.asinh(Math.tan(latitude * Math.PI / 180));
const [[west, north], [east], [, south]] = placement;
const mapSize = 680;
const project = ([lon, lat]: number[]) => [
  (lon - west) / (east - west) * mapSize,
  (mercator(north) - mercator(lat)) / (mercator(north) - mercator(south)) * mapSize,
];

function showOverview(board: HTMLElement, points: HotspotFeature[], cutoff: number) {
  const symbols = board.querySelector("[data-overview-symbols]")!;
  const bins = new Map<string, { x: number; y: number; count: number }>();
  const states = new Map<string, number>();
  const hourly = Array<number>(24).fill(0);
  for (const { geometry, properties } of points) {
    const [x, y] = project(geometry.coordinates);
    const key = `${Math.floor(x / 10)},${Math.floor(y / 10)}`;
    const cell = bins.get(key) ?? { x: 0, y: 0, count: 0 };
    cell.x += x;
    cell.y += y;
    cell.count++;
    bins.set(key, cell);
    const state = properties.state || "Without a state assignment";
    states.set(state, (states.get(state) ?? 0) + 1);
    const age = Math.min(23, Math.max(0, Math.floor((cutoff - Date.parse(properties.observed_at)) / hour)));
    hourly[23 - age]++;
  }
  for (const { x, y, count } of [...bins.values()].sort((a, b) => b.count - a.count)) {
    const band = count >= 20 ? 4 : count >= 10 ? 3 : count >= 4 ? 2 : 1;
    symbols.append(graphic("circle", { cx: (x / count).toFixed(1), cy: (y / count).toFixed(1),
      r: [0, 3.5, 5.5, 8, 11][band], "data-band": band }));
  }
  const fallback = board.querySelector("[data-overview-table]")!;
  fallback.append(tableFallback("Hotspots on the map by state or union territory", ["Place", "Hotspots"],
    [...states].sort((a, b) => b[1] - a[1]).map(([name, count]) => [name, formatCount(count)])));
  board.querySelector("[data-overview-status]")!.textContent = points.length ? "" : "No tree-cover hotspots were recorded in this snapshot.";
  return hourly.map((count, i): [string, number] => [
    i === 23 ? "Last hour" : `${24 - i} to ${23 - i} hours before cutoff`, count,
  ]);
}

type RankedPlace = { place: Place; count: number };

async function rankDistricts(areas: Areas, india: Awaited<ReturnType<Areas["india"]>>, period: Period) {
  const published = india.top_districts?.[period];
  if (published) return published.map(([place, count]) => ({ place, count }));
  // A state's total is an upper bound for each district in it. Skip states
  // only once they cannot enter the top five, including tied counts.
  const states = new Map(areas.index.states.map(state => [state.lgd_code, state]));
  const candidates: [Place, number][] = [];
  const rank = new Map(india.top_areas?.[period] ?? []);
  // States outside the publisher's top ten can still have a leading district.
  const ceiling = rank.size === 10 ? [...rank.values()].at(-1)! : 0;
  for (const state of states.values()) {
    const upper = rank.get(state.lgd_code) ?? ceiling;
    if (upper) candidates.push([state, upper]);
  }
  candidates.sort((a, b) => b[1] - a[1]);
  let top: RankedCount[] = [];
  for (let start = 0; start < candidates.length; start += 4) {
    if (top.length >= 5 && candidates[start][1] < top[4][1]) break;
    const leaders = await Promise.all(candidates.slice(start, start + 4).map(async ([state]) =>
      (await areas.summary(state)).top_areas?.[period] ?? []));
    top = [...top, ...leaders.flat()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
  }
  const shards = await collect([...new Set(top.map(([code]) => code.slice(0, 2)))], prefix => areas.shard(prefix));
  const districts = new Map(shards.flat().filter(place => place.state_lgd_code).map(place => [place.lgd_code, place]));
  return top.flatMap(([code, count]) => districts.has(code) ? [{ place: districts.get(code)!, count }] : []);
}

function rankTable(ranks: RankedPlace[], caption: string) {
  return table(caption, ["Place", "Tree-cover hotspots"], ranks.map(({ place, count }) => {
    const label = element("span", "", "rank-place");
    label.append(link(place.name, placeHref(place)));
    if (place.state_name) label.append(element("small", place.state_name));
    const total = element("span", "", "rank-value");
    const bar = element("span", "", "mini-bar");
    bar.setAttribute("aria-hidden", "true");
    bar.style.setProperty("--bar-fill", `${count / (ranks[0]?.count || 1) * 100}%`);
    total.append(bar, element("span", formatCount(count)));
    return [label, total];
  }), [1]);
}

async function showRankings(board: HTMLElement, areas: Areas, india: Awaited<ReturnType<Areas["india"]>>) {
  await preparePlaceLinks();
  const region = board.querySelector<HTMLElement>("[data-rank-results]")!;
  const period = board.querySelector<HTMLSelectElement>("[data-rank-period]")!;
  const kind = board.querySelector<HTMLSelectElement>("[data-rank-kind]")!;
  const states = new Map(areas.index.states.map(state => [state.lgd_code, state]));
  const districtRanks = new Map<Period, ReturnType<typeof rankDistricts>>();
  let revision = 0;
  async function update() {
    const request = ++revision;
    const window = period.value as Period;
    const group = kind.value;
    const caption = `${group === "states" ? "Leading states and union territories" : "Leading districts"} · ${periods.find(([key]) => key === window)![1]}`;
    region.setAttribute("aria-busy", "true");
    try {
      let rankings: RankedPlace[];
      if (group === "states") {
        rankings = (india.top_areas?.[window] ?? []).slice(0, 5)
          .flatMap(([code, count]) => states.has(code) ? [{ place: states.get(code)!, count }] : []);
      } else {
        if (!districtRanks.has(window)) districtRanks.set(window, rankDistricts(areas, india, window)
          .catch(error => { districtRanks.delete(window); throw error; }));
        rankings = await districtRanks.get(window)!;
      }
      if (request !== revision) return;
      region.replaceChildren(rankings.length ? rankTable(rankings, caption) : element("p", "No ranked areas in this snapshot.", "chart-note"));
    } catch {
      if (request === revision) region.replaceChildren(element("p", "Rankings are unavailable.", "chart-note"));
    } finally {
      if (request === revision) region.removeAttribute("aria-busy");
    }
  }
  period.addEventListener("change", update);
  kind.addEventListener("change", update);
  period.disabled = kind.disabled = false;
  await update();
}

export async function situationBoard(board: HTMLElement, endpoint: string) {
  const mapStatus = board.querySelector("[data-overview-status]")!;
  const countStatus = board.querySelector("[data-india-status]")!;
  const seasonStatus = board.querySelector("[data-season-status]")!;
  const mapPoints = pagePublication(endpoint).then(version => version.snapshot.map_budget.points_24h_gzip_bytes <= initialDataBytes
    ? version.dayPoints("points") : null).catch(() => undefined);
  try {
    const areas = await pageAreas(endpoint);
    const time = board.querySelector<HTMLTimeElement>("[data-board-time]")!;
    time.dateTime = areas.index.as_of;
    time.textContent = snapshotLabel(time.dateTime);
    time.parentElement!.hidden = false;
    const map = mapPoints.then(points => {
      if (points) return showOverview(board, points, Date.parse(areas.index.as_of));
      mapStatus.textContent = points === null ? "Open the interactive map to see hotspot locations for this snapshot."
        : "Hotspot locations are unavailable.";
      return [];
    });
    await Promise.allSettled([
      areas.india().then(async india => {
        const kpis = board.querySelector("[data-india-kpis]")!;
        const day = kpi("Tree-cover hotspots · 24 h", india.periods.last_24h.map_detections);
        kpis.append(day, kpi("Tree-cover hotspots · 7 d", india.periods.last_7d.map_detections,
          dailyTrend(dailySeries(india, areas), areas.index.as_of), "Recent IST calendar days"));
        countStatus.textContent = "";
        void showRankings(board, areas, india);
        const hourly = await map;
        if (hourly.length) day.replaceWith(kpi("Tree-cover hotspots · 24 h", india.periods.last_24h.map_detections, hourly, "Hourly counts"));
      }).catch(() => { countStatus.textContent = "India counts are unavailable."; }),
      areas.seasons().then(seasons => {
        const sorted = orderedSeasons(seasons);
        board.querySelector("[data-india-season]")!.append(
          seasonCurve(sorted.map(national => ({ national, bins: national })), areas), matchedDays(sorted[0], sorted[0], "h3"));
        seasonStatus.textContent = "";
      }).catch(() => { seasonStatus.textContent = "Season comparisons are unavailable."; }),
    ]);
  } catch {
    mapStatus.textContent = "Hotspot locations are unavailable.";
    countStatus.textContent = "India counts are unavailable.";
    seasonStatus.textContent = "Season comparisons are unavailable.";
  }
}
