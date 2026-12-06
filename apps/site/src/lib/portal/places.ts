import { showTrackedFires, type TrackedFire } from "../../components/fires/tracked-fires";
import { dossierEnabled, outlookEnabled, recurrenceEnabled } from "../fire-map/config";
import { initialDataBytes } from "../fire-map/publication";
import { pageHref } from "../pages";
import { stateNames } from "../place-search";
import { areaPath, displayPlace, pageAreas, periods, placeHref, preparePlaceLinks, words, type Areas, type Place } from "./areas";
import { drawSeasonChart, orderedSeasons } from "./charts";
import { placesDirectory } from "./directory";
import { element, link } from "./dom";
import { loadPanel, publishCutoff } from "./panels";
import { drawCalendar, drawHeatOutput } from "./place-charts";
import { showRecurrence } from "./recurrence";
import { fillKpi, fillRankedList } from "./tiles";

async function findPlace(areas: Areas, path: string | null, legacy: string | null) {
  const [stateSlug, districtSlug, extra] = path?.split("/") ?? [];
  if (extra !== undefined) return null;
  const state = areas.index.states.find(place => stateSlug ? place.slug === stateSlug :
    legacy && words(place.name).join(" ") === words(legacy).join(" "));
  if (!state) return null;
  const place = districtSlug ? (await areas.districts(state)).find(district =>
    district.slug === districtSlug && areaPath(district) === path) : state;
  return place ? { state, place } : null;
}

function showPlaceHeader(board: HTMLElement, place: Place, state: Place) {
  const district = Boolean(place.state_lgd_code);
  const name = displayPlace(place.name);
  board.querySelector("[data-page-title]")!.textContent = name;
  document.title = `${name} | Open FIMRA`;
  const code = board.querySelector("[data-place-code]")!;
  board.querySelector("[data-place-type]")!.textContent = district ? `District of ${displayPlace(state.name)}` : "State or union territory";
  code.textContent = "LGD " + place.lgd_code;
  const crumbs = board.querySelector<HTMLElement>("[data-place-crumbs]")!;
  const current = element("span", name);
  current.setAttribute("aria-current", "page");
  const items = [link("Places", pageHref("places")), ...(district ? [link(displayPlace(state.name), placeHref(state))] : []), current];
  crumbs.querySelector("ol")!.replaceChildren(...items.map(item => {
    const entry = element("li");
    entry.append(item);
    return entry;
  }));
  crumbs.hidden = false;
}

async function mapView(areas: Areas, place: Place, fires: Promise<TrackedFire[]>) {
  const district = Boolean(place.state_lgd_code);
  const points = areas.version.snapshot.map_budget.points_24h_gzip_bytes <= initialDataBytes
    ? areas.version.dayPoints("points").catch(() => []) : [];
  const [hotspots, events] = await Promise.all([points, fires]);
  const locations = [...hotspots.filter(({ properties }) =>
    String(district ? properties.district_lgd_code : properties.state_lgd_code) === place.lgd_code).map(item => item.geometry.coordinates),
  ...events.flatMap(event => event.location ? [event.location] : [])].filter(([lon, lat]) =>
    Number.isFinite(lon) && Number.isFinite(lat) && lon >= 45 && lon <= 120 && lat >= -6 && lat <= 50);
  if (!locations.length) return null;
  const longitudes = locations.map(([lon]) => lon), latitudes = locations.map(([, lat]) => lat);
  const [west, south, east, north] = [Math.min(...longitudes), Math.min(...latitudes), Math.max(...longitudes), Math.max(...latitudes)];
  const span = Math.max(east - west, (north - south) * 1.45, place.state_lgd_code ? .55 : 4.5);
  const zoom = Math.max(2, Math.min(9, Math.log2(190 / span)));
  return [(west + east) / 2, (south + north) / 2, zoom].map(value => value.toFixed(3)).join(",");
}

export function placeBoard(board: HTMLElement, endpoint: string) {
  const query = new URLSearchParams(location.search);
  const path = board.dataset.placePath || query.get("place");
  const legacy = query.get("state");
  if (!path && !legacy) {
    const directory = board.querySelector<HTMLElement>("[data-directory]")!;
    if (endpoint) placesDirectory(directory, endpoint, query.get("districts"));
    return;
  }
  const detail = board.querySelector<HTMLElement>("[data-place-detail]")!;
  const directory = board.querySelector<HTMLElement>("[data-directory]");
  if (directory) directory.hidden = true;
  detail.hidden = false;
  const fallback = !path && stateNames.find(name => name === legacy);
  if (fallback) detail.querySelector("[data-page-title]")!.textContent = fallback;
  if (!endpoint) return;
  void loadPanel(detail, "place", async content => {
    const areas = await pageAreas(endpoint);
    const [found] = await Promise.all([findPlace(areas, path, legacy), preparePlaceLinks()]);
    if (!found) {
      content.querySelector<HTMLElement>("[data-place-not-found]")!.hidden = false;
      return;
    }
    const { place, state } = found;
    const name = displayPlace(place.name);
    const district = Boolean(place.state_lgd_code);
    showPlaceHeader(detail, place, state);
    publishCutoff(detail, areas.index.as_of);
    const outlook = outlookEnabled ? detail.querySelector<HTMLElement>("[data-regional-outlook]") : null;
    if (outlook) void import("./outlook-summary").then(({ showRegionalOutlook }) => showRegionalOutlook(outlook, areas, place));
    const summary = await areas.summary(place);
    content.querySelector<HTMLElement>("[data-place-observations]")!.hidden = false;
    const tiles = [...content.querySelectorAll(".kpi-tile")];
    periods.forEach(([period], i) => fillKpi(tiles[i], summary.periods[period].map_detections, "Published satellite observations"));
    fillKpi(tiles[3], summary.periods.season_to_date.observed_fire_days, "IST calendar dates · all published sensors");
    drawHeatOutput(content, summary);

    const seasonStart = `${areas.index.current_season}-11-01T00:00:00+05:30`;
    const fires = dossierEnabled ? showTrackedFires(content, endpoint, { place, seasonStart }) : Promise.resolve([]);
    const map = detail.querySelector<HTMLAnchorElement>("[data-place-map]")!;
    const download = detail.querySelector<HTMLAnchorElement>("[data-place-download]")!;
    download.textContent = `Download ${district ? "district" : "state"} data`;
    download.href = await areas.href(areas.summaryPath(place));
    detail.querySelector<HTMLElement>("[data-place-actions]")!.hidden = false;
    const recurrence = detail.querySelector<HTMLAnchorElement>("[data-recurrence-map]");
    const bounds = place.map_bounds;
    // The map slice fits published extents from #bbox. Older registries
    // have no extent, so use the existing camera query when observations
    // can centre it and retain the LGD code for the map to resolve later.
    const hash = bounds ? `#bbox=${bounds.join(",")}` : `#place=${place.lgd_code}`;
    const setMapLinks = (view?: string) => {
      const camera = view ? { view } : undefined;
      map.href = pageHref("map") + "?" + new URLSearchParams({ window: "7d", ...camera }) + hash;
      if (recurrence) recurrence.href = pageHref("map") + "?" + new URLSearchParams({ recurrence: "1", ...camera }) + hash;
    };
    map.textContent = `View ${name} on Fire Map`;
    setMapLinks();
    if (!bounds) void mapView(areas, place, fires).then(view => {
      if (view) setMapLinks(view);
    });

    if (!district) {
      content.querySelector<HTMLElement>("[data-place-districts]")!.hidden = false;
      void loadPanel(content, "districts", async section => {
        const districts = new Map((await areas.districts(state)).map(item => [item.lgd_code, item]));
        section.querySelector<HTMLAnchorElement>("[data-rank-link]")!.href =
          pageHref("places") + "?" + new URLSearchParams({ districts: state.slug });
        fillRankedList(section, (summary.top_areas?.last_7d ?? []).slice(0, 5).flatMap(([code, count]) => {
          const item = districts.get(code);
          return item ? [{ label: displayPlace(item.name), href: placeHref(item), count }] : [];
        }));
      });
    }
    const seasons = () => areas.seasons().then(orderedSeasons);
    void loadPanel(content, "place-season", async section => {
      const archive = await seasons();
      const series = await Promise.all(archive.map(async national => ({ national, bins: await areas.areaSeason(place, national) })));
      drawSeasonChart(section, series, areas, true);
      drawCalendar(section, summary, areas, archive[0]);
    });
    if (recurrenceEnabled) void showRecurrence(content, areas, seasons, place);
  });
}
