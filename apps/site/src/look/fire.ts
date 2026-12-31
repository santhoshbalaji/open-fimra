import { firmsAcknowledgement, terrainCredit, terrainLicence, terrainNotice, wc } from "../lib/credits";
import { dossierCopy as c } from "../lib/dossier/copy";
import { findEvent, readLegacyOutline, readWeather, validId, type EventSummary, type Outline, type Weather } from "../lib/dossier/data";
import { imageryContent } from "../lib/dossier/imagery";
import { extent, fireMapHref, outlineArea, polygons } from "../lib/dossier/outline";
import { samePass } from "../lib/dossier/one-pass";
import { missedPasses, passRows, type PassRow } from "../lib/dossier/passes";
import { creditNote, firePlaces, history, isHeat, meteosat, percent, progression, range, settingEvidence,
  units } from "../lib/dossier/render";
import { formatCount } from "../lib/numbers";
import { firePageHref, pageHref } from "../lib/pages";
import { numbersHref } from "./number-links";
import { asset } from "../lib/paths";
import { fileLink } from "../lib/save-file";
import { dossierPublication } from "../lib/fire-map/config";
import { pagePublication } from "../lib/fire-map/publication";
import { displayPlace, pageAreas, placeHref, placeCodeHref, preparePlaceLinks } from "../lib/portal/areas";
import { element, link } from "../lib/portal/dom";
import { loadPanel } from "../lib/portal/panels";
import { timeLabel } from "../lib/timestamps";
import { ask } from "./again";
import { ago, showCutoff } from "./cutoff";
import { readForecast } from "./forecast";
import { nearestHospitals } from "./hospitals";
import { showRule } from "./large-rule";
import { showPictures } from "./pictures";
import { mapsAppHref, middleOf, positionText } from "./position";
import { bindPosition, bindShare } from "./share";
import { ageAt, type Bounds, type Mark } from "./map/view";
import type { FireDrawing } from "./map/fire-layer";
import { fold, foldSection } from "./fold";
import { nearbyFires, spotsAt, type Nearby } from "./nearby";
import { followUp, newestPasses, stamp } from "./newest";
import { directions } from "./numbers";
import { dayRange, seenBy, seenOver, spanWords } from "./passes-time";
import { monthHref } from "./month";
import { isMonth, openMonths } from "../lib/fire-map/months";
import type { NearbyPoint } from "../lib/fire-map/nearby-history";
import { isPlaceKey, placeKey } from "../lib/portal/place-key";
import { showTimeline } from "./timeline";

export { fireLayer, fireKey } from "./map/fire-layer";

export interface FirePanelOptions {
  current: () => boolean;
  merged: (id: string) => void;
  fit: (bounds: Bounds) => void;
  parent: (state: string, label: string) => void;
  draw: (drawing: FireDrawing) => void;
  nearby: (at?: NearbyPoint, bounds?: Bounds) => Promise<void>;
  stage: HTMLElement;
  returnTo?: string;
  steps: HTMLElement;
  share: HTMLButtonElement;
  month?: string;
  state?: string;
  point?: [number, number];
  window: string;
}

function fireNumberLinks(board: HTMLElement, window: string, path: string, state?: string, district?: string) {
  const query = new URLSearchParams(location.search);
  const large = query.get("large") === "1";
  const key = new URLSearchParams(location.hash.slice(1)).get("place");
  const context = isPlaceKey(key) ? key.split("-") : undefined;
  const season = window === "season" ? Number(query.get("season")) || undefined : undefined;
  const place = context ? placeCodeHref(context[0], context[1]) : path;
  board.querySelector<HTMLAnchorElement>("[data-fire-numbers]")!.href = numbersHref(place, { window, large });
  board.querySelector<HTMLAnchorElement>("[data-fire-all]")!.href = numbersHref(pageHref("dossier"), {
    window, large, season, state: context?.[0] ?? state, district: context ? context[1] : district,
  });
  board.querySelector<HTMLElement>("[data-fire-links]")!.hidden = false;
}

let markup: Promise<string> | undefined;
function readMarkup() {
  return markup ??= fetch(asset("fire-panel/"), { signal: AbortSignal.timeout(12_000) }).then(response => {
    if (!response.ok) throw new Error("Fire panel unavailable");
    return response.text();
  }).catch(error => { markup = undefined; throw error; });
}

const timeOf = (date: string) => Object.assign(element("time", timeLabel(date)), { dateTime: date });

/** A link that sits inside a sentence. */
function inline(label: string, href: string) {
  const node = link(label, href);
  node.dataset.proseLink = "";
  return node;
}

function fillFacts(list: HTMLElement, rows: [string, string | HTMLElement][]) {
  list.replaceChildren(...rows.map(([label, value]) => {
    const row = element("div");
    const data = element("dd");
    data.append(value);
    row.append(element("dt", label), data);
    return row;
  }));
}

/** The colours of the map: 24 hours, 3 days, 7 days, and older. */
const ageOf = (cutoff: number, date: string): Mark["age"] => cutoff - Date.parse(date) >= 7 * 86_400_000 ? 3 : ageAt(cutoff, date);

function showLand(line: HTMLElement, ground: HTMLElement, preview: HTMLElement, event: EventSummary) {
  const { land_cover_shares: cover, terrain } = event.dossier?.context ?? {};
  const land = Object.entries(c.landClasses).flatMap(([code, label]) =>
    cover && cover[code] > 0 ? [{ label, share: cover[code] }] : []).sort((a, b) => b.share - a.share).slice(0, 3);
  const tree = land.find(({ label }) => label === c.landClasses[10]);
  if (tree) preview.textContent = `${percent(tree.share)} tree cover`;
  line.textContent = land.length ? land.map(({ label, share }) => `${percent(share)} ${label.toLowerCase()}`).join(" · ")
    : event.viirs_count < 50
      ? `${formatCount(Math.round(event.tree_cover_share * event.viirs_count))} of ${formatCount(event.viirs_count)} hotspots are in forest or tree cover`
      : `${percent(event.tree_cover_share)} of the hotspots are in forest or tree cover`;
  const { elevation_m: height, slope_deg: slope, aspect_deg: aspect } = terrain ?? {};
  ground.textContent = [height && `Height ${range(height, "m")}`, slope && `Slope ${range(slope, "°").replace(" °", "°")}`,
    aspect && `Slope faces ${directions(...aspect)}`].filter(Boolean).join(" · ");
  ground.hidden = !ground.textContent;
}

/** Name the beat, range and division. Hosts without permission for these names have none. */
async function showForest(part: HTMLElement, event: string) {
  const { version } = await pageAreas(dossierPublication);
  const found = await version.forestOf(event);
  part.hidden = !found;
  if (!found) return;
  const { beat, range: name, division, forest, recorded } = found;
  fillFacts(part.querySelector<HTMLElement>("dl")!, ([["Beat", beat], ["Range", name], ["Division", division], ["Forest", forest],
    ["Recorded forest area", recorded ? "Yes" : undefined]] satisfies [string, string | undefined][])
    .flatMap(([label, value]) => value ? [[label, value]] : []));
  part.querySelector("[data-forest-source]")!.textContent = `At the position on this page. The fire can be in the next beat. ${found.credit}`;
  return part;
}

/** List the nearest public hospitals, each with a link to a maps app. */
async function showHospitals(section: HTMLElement, position: readonly [number, number], state: number | null) {
  const { version } = await pageAreas(dossierPublication);
  const found = await version.hospitalsAround(position, state);
  const near = found ? nearestHospitals(position, found.hospitals) : [];
  section.hidden = !near.length;
  if (!found || !near.length) return section;
  section.querySelector("ul")!.replaceChildren(...near.map(hospital => {
    const row = link("", mapsAppHref(hospital.at, navigator.userAgent));
    row.rel = "noreferrer";
    const name = element("span", hospital.name);
    name.append(element("small", hospital.kind));
    const distance = element("b", hospital.km < 1 ? "Under 1 km" : `${Math.round(hospital.km)} km`);
    distance.append(element("small", hospital.direction));
    row.append(name, distance);
    const item = element("li");
    item.append(row);
    return item;
  }));
  const licence = inline("Government Open Data License - India", found.licence);
  section.querySelector("[data-hospital-source]")!.replaceChildren(
    "Distances are in a straight line from the fire, and roads are longer. Choose a hospital to open it in a maps app. "
    + `Source: ${found.credit}, ${found.updated}, `, licence, ".");
  return section;
}

/** The record keeps metres per second. The page shows one unit for wind. */
const kmh = (speed: number) => Math.round(speed * 3.6);

/** One line on the page, and every value under the details. */
function showWeather(board: HTMLElement, all: HTMLElement, weather?: Weather | null) {
  const line = board.querySelector<HTMLElement>("[data-weather]")!, source = board.querySelector<HTMLElement>("[data-weather-source]")!;

  if (!weather || (!weather.sample_count && weather.rain_24h_mm == null && weather.rain_72h_mm == null)) {
    const unavailable = board.querySelector<HTMLElement>("[data-weather-unavailable]")!;
    unavailable.textContent = "No weather data for this fire yet.";
    unavailable.hidden = false;
    all.closest("details")!.hidden = true;
    return;
  }
  const { wind_speed_min_m_s: low, wind_speed_max_m_s: high, wind_from: from, temperature_max_c: warmest, rh_min_pct: driest } = weather;
  const wind = low == null || high == null ? c.unavailableValue : range([kmh(low), kmh(high)], "km/h");
  const humidity = units(driest, "%").replace(" %", "%");
  line.textContent = [`High ${units(warmest, "°C")}`, `Wind ${wind}`, `Lowest humidity ${humidity}`]
    .filter(text => !text.endsWith(c.unavailableValue)).join(" · ") || "Only the rain is known. See all details.";
  board.querySelector<HTMLElement>("[data-weather-section]")!.hidden = false;
  board.querySelector<HTMLElement>("[data-weather-preview]")!.textContent =
    [warmest == null ? "" : units(warmest, "°C"), low == null || high == null ? "" : wind].filter(Boolean).join(" · ");
  fillFacts(all, [
    [c.wind, wind],
    [c.windFrom, from ? directions(from.start_deg, from.clockwise_span_deg) : c.unavailableValue],
    ["Lowest humidity", humidity],
    [c.temperature, units(warmest, "°C")],
    ["Rain, 24 hours", units(weather.rain_24h_mm, "mm")], ["Rain, 72 hours", units(weather.rain_72h_mm, "mm")],
  ]);
  source.textContent = weather.source === "era5_land" ? `${c.weatherEra5} ${weather.credit ?? ""}` : c.weatherSource;
}

/** List the other fires on the same marks, newest first. Two are enough to start with. */
function showNearby(section: HTMLElement, { fires }: Nearby, passes: readonly string[], returnTo?: string) {
  const list = section.querySelector("ul")!, more = section.querySelector<HTMLButtonElement>("[data-nearby-more]")!;
  section.hidden = !fires.length;
  if (!fires.length) return;
  section.querySelector("[data-nearby-preview]")!.textContent = formatCount(fires.length);
  // A hotspot has its own second, and the table above has the minute of its pass. Both name the same pass.
  const minute = (date: string) => passes.find(pass => Math.abs(Date.parse(pass) - Date.parse(date)) <= samePass) ?? date;
  const show = (count: number) => {
    list.replaceChildren(...fires.slice(0, count).map(({ event, last, district, hotspots }) => {
      const row = link("", firePageHref(event)), number = element("b", `${formatCount(hotspots)} ${hotspots === 1 ? "hotspot" : "hotspots"}`);
      if (district) row.dataset.fireName = `Possible fire in ${displayPlace(district)}`;
      row.append(element("span", [district ? displayPlace(district) : "District not known", last && stamp(minute(last))].filter(Boolean).join(" · ")), number);
      const item = element("li");
      item.append(row);
      return item;
    }));
    more.hidden = fires.length <= count;
  };
  const rest = returnTo && fires.slice(2).some(({ event }) => new URL(firePageHref(event), location.href).href === returnTo);
  show(rest ? fires.length : 2);
  more.textContent = `See all ${formatCount(fires.length)} nearby`;
  more.onclick = () => {
    show(fires.length);
    list.querySelectorAll("a")[2].focus();
  };
  return section;
}

function saveState() {
  const state = element("p", "", "note");
  state.setAttribute("role", "status");
  return state;
}

function details(event: EventSummary, objectUrl: string, facts: HTMLElement, weather: HTMLElement, rule: HTMLElement) {
  const rows: HTMLElement[] = [fold("Times, size and fire ID", facts, ...event.tier === "large" ? [rule] : []), fold("All weather values", weather)];
  const detail = event.dossier;
  const setting = settingEvidence(event);
  if (setting) rows.push(foldSection(setting));
  if (detail?.progression?.steps?.length) rows.push(foldSection(progression(event)));
  if (detail?.meteosat) {
    rows.push(foldSection(meteosat(detail.meteosat, detail.credits.find(item => item.id === "lsasaf"))));
  }
  const imagery = imageryContent(detail?.imagery);
  if (imagery) rows.push(fold("Daily pictures from NASA", imagery));

  const files = element("p", "", "links"), saved = saveState();
  files.append(fileLink("Fire data (JSON)", objectUrl + "summary.json", `fire-${event.id}.json`, saved));
  if (event.footprint?.file === "outline.geojson") {
    files.append(fileLink("Outline (GeoJSON)", objectUrl + "outline.geojson", `fire-${event.id}-outline.geojson`, saved));
  }
  rows.push(fold("Download", files, element("p", "CC BY 4.0. Keep the source credits."), saved));

  const changes = history(event);
  changes.querySelector("h2")!.textContent = "Changes to this fire’s data";
  rows.push(foldSection(changes));

  const terrain = element("p", terrainCredit + ". " + terrainNotice + ". ");
  terrain.append(inline("Terrain licence", terrainLicence));
  const land = element("p", c.landCoverSource + " ");
  land.append(inline("ESA WorldCover data and licence", wc));
  rows.push(fold("Sources and credits", element("p", c.frpLimit),
    ...(detail?.credits ?? []).filter(item => !["lsasaf", "ghsl"].includes(item.id ?? "")).map(creditNote),
    ...(detail?.credits.some(item => item.credit === firmsAcknowledgement) ? [] : [element("p", firmsAcknowledgement)]), land, terrain));
  return rows;
}

function fireHistory(section: HTMLDetailsElement, id: string, position: () => NearbyPoint | undefined, options: FirePanelOptions) {
  void pagePublication(dossierPublication).then(version => {
    if (!options.current() || !section.hidden || !version.snapshot.seen_before || !position()) return;
    section.hidden = false;
    if (section.parentElement?.hasAttribute("data-past-history-room")) section.parentElement.hidden = false;
    let loading = false;
    const open = async () => {
      const at = position();
      if (!section.open || !at || loading) return;
      loading = true;
      try {
        const [{ seenSection }, { nearbyBounds }] = await Promise.all([
          import("./map/nearby-panel"), import("../lib/fire-map/nearby-history"),
        ]);
        if (!options.current()) return;
        section.removeEventListener("toggle", open);
        seenSection(version, at, { open: section.open, section, fire: id,
          changed: expanded => void options.nearby(expanded ? at : undefined, expanded ? nearbyBounds(at) : undefined) });
      } catch {
        section.querySelector('[role="status"]')!.textContent = "Couldn’t load past seasons within 5 km. Reopen this section to try again.";
        loading = false;
      }
    };
    section.addEventListener("toggle", open);
  }, () => { /* The history is unavailable on this copy. */ });
}

function show(board: HTMLElement, found: NonNullable<Awaited<ReturnType<typeof findEvent>>>, requested: string, options: FirePanelOptions) {
  const { event, path, objectUrl } = found;
  const { current, steps, stage } = options;
  const part = (name: string) => board.querySelector<HTMLElement>(`[data-${name}]`)!;
  const [state, district] = firePlaces(event);
  if (event.state_lgd_code && state) options.parent(String(event.state_lgd_code), displayPlace(state.name));
  const title = (isHeat(event) ? "Steady heat" : "Possible fire") + (event.district_name ? ` in ${event.district_name}` : "");
  part("title").textContent = title;
  document.title = `${title} | Open FIMRA`;
  const size = { sighting: "Seen once", tracked: "Seen more than once", large: "Large possible fire", persistent_stationary_heat: "Heat at the same place" };
  const place = part("place");
  const stateName = state?.name ?? event.state_name;
  const stateLine = part("fire-state");
  place.replaceChildren(stateLine);
  stateLine.replaceChildren();
  if (stateName) stateLine.append(state ? inline(displayPlace(stateName), numbersHref(state.href, { window: options.window })) : displayPlace(stateName), " · ");
  if (state) {
    const stateLink = board.querySelector<HTMLAnchorElement>("[data-open-state]")!;
    stateLink.href = numbersHref(state.href, { window: options.window });
    stateLink.textContent = `See the numbers for ${displayPlace(state.name)}`;
    stateLink.hidden = false;
  }
  place.append(size[event.tier], isHeat(event) ? "" : " · Not confirmed");
  const duration = event.tier === "large" ? ` · ${seenOver(event.first_seen, event.last_seen)}` : "";
  if (duration) {
    const topDuration = element("span", duration);
    topDuration.dataset.fireDuration = "";
    place.append(topDuration);
  }
  fireNumberLinks(board, options.window, (district ?? state)?.href ?? pageHref("places"),
    event.state_lgd_code ? String(event.state_lgd_code) : undefined, event.district_lgd_code ? String(event.district_lgd_code) : undefined);
  if (district) {
    const more = board.querySelector<HTMLAnchorElement>("[data-district]")!;
    more.textContent = `See ${displayPlace(district.name)} district`;
    more.href = numbersHref(district.href, { window: options.window });
    more.hidden = false;
  }

  const heat = isHeat(event), cutoff = found.asOf ?? new Date().toISOString();
  if (found.asOf) showCutoff(part("cutoff"), found.asOf, "Updated");
  const passes = passRows(event), newest = newestPasses(event, passes, cutoff);
  part("headline").textContent = newest.headline;
  part("headline-detail").textContent = newest.detail;
  part("sky").textContent = newest.sky;
  const seenAt = (date: string) => Object.assign(element("time", stamp(date, newest.ended)), { dateTime: date });
  fillFacts(part("heat"), [
    [heat ? "Last heat here" : "Last heat in this fire", seenAt(newest.here)],
    ...(newest.nearby ? [["Last heat nearby", seenAt(newest.nearby)] as [string, HTMLElement]] : []),
    ...(newest.coarse ? [[`Last heat seen by ${newest.coarse.satellite}`, seenAt(newest.coarse.date)] as [string, HTMLElement]] : []),
  ]);
  const notice = part("notice");
  notice.textContent = [requested !== event.id ? "The fire you asked for is now part of this one." : "",
    event.tier === "sighting" ? c.sighting : "", heat ? c.heat : ""].filter(Boolean).join(" ");
  notice.hidden = !notice.textContent;

  const age = ageOf(Date.parse(cutoff), event.last_seen);
  part("observations").dataset.age = heat ? "steady" : String(age);
  const facts = element("dl", "", "facts"), allWeather = element("dl", "", "facts");
  facts.dataset.facts = "";
  allWeather.dataset.allWeather = "";
  let nearby: Nearby | undefined;
  let active: PassRow | undefined;
  let outline: Outline | null | undefined;
  let fitted = false;
  const now = Date.parse(cutoff);
  const single = passes.flatMap(pass => pass.outline ?? []);
  const openMap = board.querySelector<HTMLAnchorElement>("[data-open-map]")!;
  const dates = part("picture-dates");
  const detailsRow = board.querySelector<HTMLDetailsElement>("[data-fire-details]")!;
  part("show-details").onclick = () => {
    detailsRow.open = true;
    detailsRow.querySelector("summary")!.focus();
  };
  const showMap = () => {
    if (!current()) return;
    const chosen = active;
    const shapes = outline ? [outline] : single;
    const bounds = extent([...shapes, ...single]);
    if (bounds && !fitted) {
      const [west, south, east, north] = bounds;
      openMap.href = fireMapHref((west + east) / 2, (south + north) / 2, Math.max(.1, (east - west) * 1.7));
      options.fit(bounds);
      fitted = true;
    }
    part("picture-note").textContent = bounds
      ? `Outlines show satellite pixels. ${single.length > 1 ? "Faint ones are earlier passes. " : ""}The size of the fire is unknown.`
      : "The outline is unavailable for this fire.";
    dates.hidden = !bounds;
    if (bounds) {
      const here = heat ? "Heat here" : `Here, ${dayRange(event.first_seen, event.last_seen, newest.ended)}`;
      const beside = nearby && newest.nearby && spotsAt(nearby, newest.nearby).length
        ? ` · Nearby, ${stamp(newest.nearby).replace(", ", " at ")}` : "";
      dates.textContent = here + beside;
    }
    options.draw({
      main: chosen?.outline ? [{ outline: chosen.outline, age: ageOf(now, chosen.date) }]
        : !active ? shapes.map(outline => ({ outline, age })) : [],
      earlier: active ? passes.flatMap(pass => pass.outline && pass.date < active!.date
        ? [{ outline: pass.outline, age: ageOf(now, pass.date) }] : []) : [],
      nearby: nearby?.spots.map(({ at, date }) => ({ at, age: ageOf(now, date) })) ?? [],
      otherOutlines: nearby?.outlines.map(({ outline, date }) => ({ outline, age: ageOf(now, date) })),
      point: !bounds ? options.point : undefined,
      age: chosen ? ageOf(now, chosen.date) : age,
      heat,
    });
  };
  showTimeline(board, event, passes, newest, { steps, stage, duration, show: pass => { active = pass; showMap(); } });
  const share = { title, address: () => location.href,
    message: `${title}${event.state_name ? ", " + displayPlace(event.state_name) : ""}. Last seen by satellite ${timeLabel(event.last_seen)}.` };
  bindShare(options.share, part("share-status"), share);
  let asked = false;
  let historyPosition = options.point;
  const offerHistory = () => fireHistory(board.querySelector<HTMLDetailsElement>("[data-fire-history]")!, event.id, () => historyPosition, options);
  offerHistory();
  /** An older fire gets its outline later, and its row keeps the place. */
  function showFacts(outline?: Outline | null, coming = false) {
    const seen = passes.length > 1 ? [["Seen", `${formatCount(passes.length)} times in ${
      spanWords(Date.parse(passes[0].date) - Date.parse(passes.at(-1)!.date))}`] as [string, string]] : [];
    const lastSeen = element("span");
    lastSeen.append(timeOf(event.last_seen), ` (${ago(event.last_seen)})`);
    const rows: [string, string | HTMLElement][] = [
      ["First seen", timeOf(event.first_seen)], ["Last seen", lastSeen], ...seen,
      ...(passes.length ? [["Satellites", seenBy(passes).replace(/^By |\.$/g, "")] as [string, string]] : []),
      ["Hotspots", formatCount(event.viirs_count)],
    ];
    if (outline) {
      const area = outlineArea(outline);
      rows.push(["Area of the satellite pixels", area > 0 && area < .1 ? "Under 0.1 sq km" : units(area, "sq km")]);
    } else if (coming) rows.push(["Area of the satellite pixels", "Loading…"]);
    const shape = passes.find(pass => pass.outline)?.outline ?? outline;
    const position = shape && middleOf(polygons(shape));
    if (position) {
      const firstPosition = !historyPosition;
      historyPosition = position;
      if (firstPosition) offerHistory();
      part("position-text").textContent = positionText(position);
      rows.push(["Position", element("code", positionText(position))]);
      bindPosition(part("position"), position, share);
      bindShare(options.share, part("share-status"), share, position);
      if (!asked && Date.now() - Date.parse(event.last_seen) < 7 * 86_400_000 && !heat) {
        void ask(board, "forecast", async () => {
          try {
            const section = await readForecast(board, async () => (await pageAreas(dossierPublication)).version.forecastAt(...position));
            if (!section.hidden) part("weather-section").hidden = false;
            return section;
          } catch (error) {
            part("weather-section").hidden = false;
            throw error;
          }
        });
        void ask(board, "hospitals", () => showHospitals(part("hospitals"), position, event.state_lgd_code));
      }
      // The marks hold seven days. Later heat nearby makes other fires likely, so their room is kept.
      if (!asked && Date.parse(cutoff) - Date.parse(event.last_seen) < followUp) {
        const section = part("nearby");
        const read = () => void ask(board, "nearby", async () => {
          try {
            nearby = await nearbyFires((await pageAreas(dossierPublication)).version, event.id, position);
          } catch (error) {
            section.hidden = true;
            throw error;
          }
          showMap();
          const returnTo = current() && document.activeElement === part("title") ? options.returnTo : undefined;
          const shown = showNearby(section, nearby, [...newest.later, ...passes].map(pass => pass.date), returnTo);
          const anchor = [...section.querySelectorAll("a")].find(link => link.href === returnTo);
          if (anchor) {
            (section as HTMLDetailsElement).open = true;
            anchor.focus();
          }
          return shown;
        });
        if ("requestIdleCallback" in window) requestIdleCallback(read, { timeout: 2000 });
        else setTimeout(read, 300);
      }
      asked = true;
    }
    rows.push(["Fire ID", element("code", event.id)]);
    fillFacts(facts, rows);
  }
  outline = event.dossier?.overview;
  // Older records keep the combined outline in a file of its own.
  const later = !outline && !event.dossier?.overview_partial ? readLegacyOutline(path, event) : null;
  showFacts(outline, Boolean(later));
  showMap();
  void later?.catch(() => null).then(found => {
    if (!current()) return;
    outline = found;
    showFacts(outline);
    showMap();
  });
  const coverage = event.dossier?.coverage;
  // The headline and the table already show the other later passes.
  const shown = { ...coverage, beside_passes: undefined };
  const missed = missedPasses(coverage?.sky_counts ? shown : { ...shown, delivered_no_detection: 0 });
  const line = part("missed");
  line.textContent = missed.length ? missed.join(". ") + ". " + (coverage?.sky_counts ? c.skyCoverageLimit : c.coverageLimit) : "";
  line.hidden = !missed.length;

  showLand(part("land"), part("terrain"), part("land-preview"), event);
  void ask(board, "forest", () => showForest(part("forest"), event.id));
  part("record").replaceChildren(...details(event, objectUrl, facts, allWeather, part("size-note")));
  const weather = event.dossier?.weather;
  if (weather) showWeather(board, allWeather, weather);
  else {
    let prefetched = found.weather;
    void ask(board, "weather", async () => {
      const pending = prefetched;
      prefetched = undefined;
      const data = pending ? await pending : await readWeather(path, event.dossier, Boolean(found.weather));
      showWeather(board, allWeather, data);
      const section = part("weather-section");
      return section.hidden ? null : section;
    });
  }
  const reportsUrl = found.reportsUrl;
  if (reportsUrl) void found.reports?.then(reports => {
    if (!current() || !reports.length) return;
    const agencies = element("ul");
    for (const report of reports) agencies.append(element("li", `${report.agency} · ${report.verified_on}`));
    const files = element("p", "", "links"), saved = saveState();
    files.append(fileLink("Agency ground reports (JSON)", reportsUrl, `fire-${event.id}-ground-reports.json`, saved));
    part("record").prepend(fold(c.groundReport, agencies, element("p", c.groundMethods), files, saved));
  });
  if (import.meta.env.PUBLIC_FIRE_IMAGERY_CROPS === "1") {
    const pictures = part("pictures");
    void ask(board, "pictures", async () => { await showPictures(pictures, event, objectUrl); return pictures; });
  }
  part("observations").hidden = false;
}

/** Show the facts of a large fire of a past season that has no page. The files of its month have them. */
async function showPast(board: HTMLElement, id: string, options: FirePanelOptions) {
  const { month, state } = options;
  if (!isMonth(month)) return false;
  const areas = await pageAreas(dossierPublication), months = await openMonths(areas.version);
  const fire = months?.has(month) && (await months.fires(month, state, !state)).find(item => item.id === id);
  if (!options.current() || !fire) return false;
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  const home = areas.index.states.find(place => place.lgd_code === fire.state);
  const district = home && (await areas.districts(home).catch(() => [])).find(place => place.lgd_code === fire.district);
  if (!options.current()) return false;
  if (home) options.parent(home.lgd_code, displayPlace(home.name));
  const title = "Possible fire" + (district ? ` in ${displayPlace(district.name)}` : "");
  part("title").textContent = title;
  document.title = `${title} | Open FIMRA`;
  const stateLine = part("fire-state");
  stateLine.textContent = home ? `${displayPlace(home.name)} · ` : "";
  part("place").replaceChildren(stateLine, `Large possible fire · ${seenOver(fire.first, fire.last)}`);
  delete part("place").dataset.waiting;
  fillFacts(part("past-facts"), [["First seen", timeOf(fire.first)], ["Last seen", timeOf(fire.last)], ["Hotspots", formatCount(fire.hotspots)],
    ...(fire.most ? [["Most in one satellite pass", formatCount(fire.most)] as [string, string]] : []),
    ["Position", element("code", positionText(fire.at))], ["Fire ID", element("code", fire.id)]]);
  const area = home && (district ? { ...district, state_lgd_code: home.lgd_code } : home);
  part<HTMLAnchorElement>("past-map").href = monthHref("map", month) + (area ? `#place=${placeKey(area)}` : "");
  const numbers = board.hasAttribute("data-state-in-back") ? home ?? area : area;
  fireNumberLinks(board, month, numbers ? placeHref(numbers) : pageHref("places"), fire.state, fire.district);
  const [lng, lat] = fire.at;
  options.fit([lng, lat, lng, lat]);
  options.draw({ main: [], earlier: [], nearby: [], age: 3, heat: false, point: fire.at });
  fireHistory(board.querySelector<HTMLDetailsElement>("[data-past-history]")!, fire.id, () => fire.at, options);
  bindShare(options.share, part("share-status"), { title, address: () => location.href,
    message: `${title}. Last seen by satellite ${timeLabel(fire.last)}.` }, fire.at);
  part("past").hidden = false;
  return true;
}

export async function fireBoard(board: HTMLElement, requested: string, options: FirePanelOptions) {
  const links = preparePlaceLinks();
  const html = await readMarkup();
  if (!options.current()) return;
  const content = board.querySelector<HTMLElement>("[data-fire-body]")!;
  content.innerHTML = html;
  void pagePublication(dossierPublication).then(version => {
    if (options.current()) showRule(board, version);
  }, () => { /* The older rule stays. */ });
  const template = content.querySelector<HTMLTemplateElement>("[data-fire-controls]")!;
  options.steps.replaceChildren(template.content);
  board.querySelector<HTMLElement>("[data-fire-wait]")!.hidden = true;
  let tries = 0;
  await loadPanel(board, "fire", async content => {
    let found: Awaited<ReturnType<typeof findEvent>> = null;
    if (validId(requested)) {
      try {
        found = await findEvent(requested, tries++ > 0);
      } catch (error) {
        await links;
        if (!options.current() || await showPast(board, requested, options).catch(() => false)) return;
        throw error;
      }
    }
    await links;
    if (!options.current()) return;
    if (!found) {
      if (validId(requested) && await showPast(board, requested, options)) return;
      content.querySelector<HTMLElement>("[data-missing]")!.hidden = false;
      return;
    }
    if (requested !== found.event.id) options.merged(found.event.id);
    show(board, found, requested, options);
  });
}
