import type { Position } from "geojson";
import { firmsAcknowledgement, terrainCredit, terrainLicence, terrainNotice, wc } from "../lib/credits";
import { dossierCopy as c } from "../lib/dossier/copy";
import { findEvent, readLegacyOutline, readWeather, validId, type EventSummary, type Outline, type Weather } from "../lib/dossier/data";
import { imageryContent } from "../lib/dossier/imagery";
import { extent, fireMapHref, locator, outlineArea, polygons } from "../lib/dossier/outline";
import { samePass } from "../lib/dossier/one-pass";
import { missedPasses, passRows, type PassRow } from "../lib/dossier/passes";
import { creditNote, firePlaces, history, isHeat, meteosat, percent, progression, range, settingEvidence,
  showGroundReports, units } from "../lib/dossier/render";
import { formatCount } from "../lib/numbers";
import { firePageHref } from "../lib/pages";
import { dossierPublication } from "../lib/fire-map/config";
import { displayPlace, pageAreas } from "../lib/portal/areas";
import { element, link } from "../lib/portal/dom";
import { loadPanel } from "../lib/portal/panels";
import { timeLabel } from "../lib/timestamps";
import { ask } from "./again";
import { ago, showCutoff } from "./cutoff";
import { readForecast } from "./forecast";
import { nearestHospitals } from "./hospitals";
import { showPictures } from "./pictures";
import { mapsAppHref, middleOf, positionText } from "./position";
import { bindPosition } from "./share";
import { bindBackground } from "./map/background";
import { openPicture, scaleBar, viewOf, type Drawing } from "./map/picture";
import { ageAt, keyItem, type Mark } from "./map/view";
import { fold, foldSection } from "./fold";
import { nearbyFires, spotsAt, type Nearby } from "./nearby";
import { followUp, newestPasses, stamp } from "./newest";
import { directions } from "./numbers";
import { dayRange, seenBy, seenOver, spanWords } from "./passes-time";
import { monthHref } from "./month";
import { isMonth, openMonths } from "../lib/fire-map/months";
import { placeKey } from "../lib/portal/place-key";
import { showTimeline } from "./timeline";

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

/** Draw the newest pass over the quieter outlines of the passes before it, or the pass that the reader chose. */
function showPicture(side: HTMLElement, passes: PassRow[], look: { heat: boolean; age: Mark["age"]; words: string }, combined?: Outline | null) {
  const single = passes.flatMap(pass => pass.outline ?? []);
  const shapes = combined ? [combined] : single;
  const bounds = extent([...shapes, ...single]);
  const frame = side.querySelector<HTMLAnchorElement>("[data-picture-link]")!;
  const note = side.querySelector<HTMLElement>("[data-picture-note]")!;
  const credit = side.querySelector<HTMLElement>("[data-picture-credit]")!;
  const key = side.querySelector<HTMLElement>("[data-picture-key]")!;
  note.hidden = credit.hidden = key.hidden = !bounds;
  if (!bounds) {
    frame.replaceChildren(element("p", "The outline is unavailable for this fire.", "note"));
    return null;
  }
  note.textContent = `Outlines show satellite pixels. ${single.length > 1 ? "Faint ones are earlier passes. " : ""}The size of the fire is unknown.`;
  key.replaceChildren(keyItem("square", look.words));
  const [west, south, east, north] = bounds;
  // An older record draws again when its outline arrives. Each drawing has its own holder, so a late one never covers the newest.
  const holder = element("div", "", "holder");
  frame.replaceChildren(holder);
  frame.href = fireMapHref((west + east) / 2, (south + north) / 2, Math.max(.1, (east - west) * 1.7));
  const newest = passes.find(pass => pass.outline);
  let chosen = newest;
  let others: Drawing["others"];
  const drawing = (): Drawing => {
    if (!chosen) return { outline: shapes.flatMap(polygons), others };
    const before = passes.filter(pass => Date.parse(pass.date) < Date.parse(chosen!.date)).flatMap(pass => pass.outline ?? []);
    return { outline: chosen.outline && polygons(chosen.outline), earlier: before.flatMap(polygons), others };
  };
  let draw = () => {}, view: ReturnType<typeof viewOf> | undefined;
  // The fire fills the frame, with a little ground around it.
  const room = Math.max(.002, Math.max(east - west, north - south) * .03);

  async function start() {
    const areas = await pageAreas(dossierPublication);
    const picture = openPicture(holder, { files: await areas.version.indiaMap(), bounds: [west - room, south - room, east + room, north + room] });
    draw = () => picture.show({ ...drawing(), steady: look.heat, age: look.age });
    draw();
    await picture.ready;
    if (!holder.isConnected) return;
    view = viewOf(picture.frame());
    const { label, width } = scaleBar(picture.frame());
    const bar = element("span", label, "scale");
    const line = element("i");
    line.style.inlineSize = `${width}px`;
    bar.append(line);
    holder.append(bar);
    const control = side.querySelector<HTMLElement>("[data-background]");
    if (control) bindBackground(control, picture, credit);
  }
  const ready = start().catch(() => {
    if (!holder.isConnected) return;
    // The drawing that ships with the site still shows where the fire is.
    const { fallback, draw: drawShape } = locator(bounds, .1);
    draw = () => {
      const [first, ...others] = chosen?.outline ? [chosen.outline] : shapes;
      drawShape(first, others, "Outline");
    };
    draw();
    holder.replaceChildren(fallback);
    credit.textContent = "Terrain and water: NOAA ETOPO, Natural Earth";
  });
  return {
    map: frame.href,
    show(pass?: PassRow) { chosen = pass ?? newest; draw(); },
    /** Add hotspots of other fires. The key names them only when they are in view. */
    async showOthers(points: readonly Position[], age: Mark["age"], words: string) {
      await ready;
      if (!holder.isConnected || !view) return;
      const { west, south, east, north } = view;
      const seen = points.filter(([lng, lat]) => lng > west && lng < east && lat > south && lat < north);
      if (!seen.length) return;
      others = { points: seen, age };
      draw();
      const item = keyItem("diamond", words);
      item.querySelector("i")!.dataset.age = String(age);
      key.append(item);
    },
  };
}

function showLand(line: HTMLElement, ground: HTMLElement, event: EventSummary) {
  const { land_cover_shares: cover, terrain } = event.dossier?.context ?? {};
  const land = Object.entries(c.landClasses).flatMap(([code, label]) =>
    cover && cover[code] > 0 ? [{ label, share: cover[code] }] : []).sort((a, b) => b.share - a.share).slice(0, 3);
  line.textContent = land.length ? land.map(({ label, share }) => `${percent(share)} ${label.toLowerCase()}`).join(" · ")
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
  delete line.dataset.waiting;
  delete source.dataset.waiting;
  if (!weather || (!weather.sample_count && weather.rain_24h_mm == null && weather.rain_72h_mm == null)) {
    line.textContent = "No weather data for this fire yet.";
    source.textContent = "";
    all.closest("details")!.hidden = true;
    return;
  }
  const { wind_speed_min_m_s: low, wind_speed_max_m_s: high, wind_from: from, temperature_max_c: warmest, rh_min_pct: driest } = weather;
  const wind = low == null || high == null ? c.unavailableValue : range([kmh(low), kmh(high)], "km/h");
  const humidity = units(driest, "%").replace(" %", "%");
  line.textContent = [`High ${units(warmest, "°C")}`, `Wind ${wind}`, `Lowest humidity ${humidity}`]
    .filter(text => !text.endsWith(c.unavailableValue)).join(" · ") || "Only the rain is known. See all details.";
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
function showNearby(section: HTMLElement, { fires }: Nearby, passes: readonly string[]) {
  const list = section.querySelector("ul")!, more = section.querySelector<HTMLButtonElement>("[data-nearby-more]")!;
  section.hidden = !fires.length;
  if (!fires.length) return;
  // A hotspot has its own second, and the table above has the minute of its pass. Both name the same pass.
  const minute = (date: string) => passes.find(pass => Math.abs(Date.parse(pass) - Date.parse(date)) <= samePass) ?? date;
  const show = (count: number) => {
    list.replaceChildren(...fires.slice(0, count).map(({ event, last, district, hotspots }) => {
      const row = link("", firePageHref(event)), number = element("b", `${formatCount(hotspots)} ${hotspots === 1 ? "hotspot" : "hotspots"}`);
      row.append(element("span", [district ? displayPlace(district) : "District not known", last && stamp(minute(last))].filter(Boolean).join(" · ")), number);
      const item = element("li");
      item.append(row);
      return item;
    }));
    more.hidden = fires.length <= count;
  };
  show(2);
  more.textContent = `See all ${formatCount(fires.length)} nearby`;
  more.onclick = () => {
    show(fires.length);
    list.querySelectorAll("a")[2].focus();
  };
  return section;
}

/** Keep the room of the first two rows while they are on their way. */
function holdNearby(section: HTMLElement) {
  section.querySelector("ul")!.replaceChildren(...[1, 2].map(() => {
    const item = element("li"), row = element("p");
    row.dataset.waiting = "";
    item.append(row);
    return item;
  }));
  section.hidden = false;
}

function details(event: EventSummary, objectUrl: string, facts: HTMLElement, weather: HTMLElement) {
  const rows: HTMLElement[] = [fold("Times, size and fire ID", facts), fold("All weather values", weather)];
  const detail = event.dossier;
  const setting = settingEvidence(event);
  if (setting) rows.push(foldSection(setting));
  if (detail?.progression?.steps?.length) rows.push(foldSection(progression(event)));
  if (detail?.meteosat) {
    rows.push(foldSection(meteosat(detail.meteosat, detail.credits.find(item => item.id === "lsasaf"))));
  }
  const imagery = imageryContent(detail?.imagery);
  if (imagery) rows.push(fold("Daily pictures from NASA", imagery));

  const files = element("p", "", "links");
  files.append(link("Fire data (JSON)", objectUrl + "summary.json"));
  if (event.footprint?.file === "outline.geojson") files.append(link("Outline (GeoJSON)", objectUrl + "outline.geojson"));
  rows.push(fold("Download", files, element("p", "CC BY 4.0. Keep the source credits.")));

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

function show(board: HTMLElement, found: NonNullable<Awaited<ReturnType<typeof findEvent>>>, requested: string) {
  const { event, path, objectUrl } = found;
  const part = (name: string) => board.querySelector<HTMLElement>(`[data-${name}]`)!;
  const [state, district] = firePlaces(event);
  const title = (isHeat(event) ? "Steady heat" : "Possible fire") + (event.district_name ? ` in ${event.district_name}` : "");
  part("title").textContent = title;
  document.title = `${title} | Open FIMRA`;
  const size = { sighting: "Seen once", tracked: "Seen more than once", large: "Large possible fire", persistent_stationary_heat: "Heat at the same place" };
  const place = part("place");
  place.replaceChildren();
  if (state) place.append(inline(displayPlace(state.name), state.href), " · ");
  else if (event.state_name) place.append(displayPlace(event.state_name) + " · ");
  place.append(size[event.tier]);
  if (event.tier === "large") place.append(` · ${seenOver(event.first_seen, event.last_seen)}`);
  delete place.dataset.waiting;
  if (district) {
    const more = board.querySelector<HTMLAnchorElement>("[data-district]")!;
    more.textContent = `See ${displayPlace(district.name)} district`;
    more.href = district.href;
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
    ...(event.tier === "large" ? [["First seen", seenAt(event.first_seen)] as [string, HTMLElement]] : []),
    ...(newest.nearby ? [["Last heat nearby", seenAt(newest.nearby)] as [string, HTMLElement]] : []),
    [heat ? "Last heat here" : "Last heat in this fire", seenAt(newest.here)],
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
  let picture: ReturnType<typeof showPicture>;
  let nearby: Nearby | undefined;
  function drawNearby() {
    if (!nearby || !newest.nearby) return;
    void picture?.showOthers(spotsAt(nearby, newest.nearby), ageOf(Date.parse(cutoff), newest.nearby),
      `Nearby, ${stamp(newest.nearby).replace(", ", " at ")}`);
  }
  let asked = false;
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
      part("position-text").textContent = positionText(position);
      rows.push(["Position", element("code", positionText(position))]);
      bindPosition(part("position"), position, { title, address: new URL(firePageHref(event.id), location.href).href,
        message: `${title}${event.state_name ? ", " + displayPlace(event.state_name) : ""}. Last seen by satellite ${timeLabel(event.last_seen)}.` });
      if (!asked && Date.now() - Date.parse(event.last_seen) < 7 * 86_400_000 && !heat) {
        void ask(board, "forecast", () => readForecast(board, async () => (await pageAreas(dossierPublication)).version.forecastAt(...position)));
        void ask(board, "hospitals", () => showHospitals(part("hospitals"), position, event.state_lgd_code));
      }
      // The marks hold seven days. Later heat nearby makes other fires likely, so their room is kept.
      if (!asked && Date.parse(cutoff) - Date.parse(event.last_seen) < followUp) {
        const section = part("nearby");
        if (newest.nearby) holdNearby(section);
        const read = () => void ask(board, "nearby", async () => {
          try {
            nearby = await nearbyFires((await pageAreas(dossierPublication)).version, event.id, position);
          } catch (error) {
            section.hidden = true;
            throw error;
          }
          drawNearby();
          return showNearby(section, nearby, [...newest.later, ...passes].map(pass => pass.date));
        });
        if ("requestIdleCallback" in window) requestIdleCallback(read, { timeout: 2000 });
        else setTimeout(read, 300);
      }
      asked = true;
    }
    rows.push(["Fire ID", element("code", event.id)]);
    fillFacts(facts, rows);
  }
  function showOutline(outline?: Outline | null, coming = false) {
    picture = showPicture(part("picture-side"), passes, { heat, age, words: heat ? "Heat here"
      : `Here, ${dayRange(event.first_seen, event.last_seen, newest.ended)}` }, outline);
    if (picture) board.querySelector<HTMLAnchorElement>("[data-map]")!.href = picture.map;
    showFacts(outline, coming);
    showTimeline(board, event, passes, newest, picture?.show);
    drawNearby();
  }
  const combined = event.dossier?.overview;
  // Older records keep the combined outline in a file of its own.
  const later = !combined && !event.dossier?.overview_partial ? readLegacyOutline(path, event) : null;
  showOutline(combined, Boolean(later));
  void later?.catch(() => null /* The page already says the outline is unavailable. */)
    .then(outline => { if (outline) showOutline(outline); else showFacts(); });
  const coverage = event.dossier?.coverage;
  // The headline and the table already show the other later passes.
  const shown = { ...coverage, beside_passes: undefined };
  const missed = missedPasses(coverage?.sky_counts ? shown : { ...shown, delivered_no_detection: 0 });
  const line = part("missed");
  line.textContent = missed.length ? missed.join(". ") + ". " + (coverage?.sky_counts ? c.skyCoverageLimit : c.coverageLimit) : "";
  line.hidden = !missed.length;

  showLand(part("land"), part("terrain"), event);
  void showForest(part("forest"), event.id).catch(() => { /* The part stays hidden. */ });
  part("record").replaceChildren(...details(event, objectUrl, facts, allWeather));
  const weather = event.dossier?.weather;
  if (weather) showWeather(board, allWeather, weather);
  else void Promise.resolve(found.weather ?? readWeather(path, event.dossier))
    .then(data => showWeather(board, allWeather, data), () => showWeather(board, allWeather));
  void found.reports?.then(reports => {
    const holder = element("div");
    showGroundReports(holder, reports);
    if (holder.firstElementChild) {
      const row = foldSection(holder.firstElementChild as HTMLElement);
      row.open = true;
      part("record").prepend(row);
    }
  });
  if (import.meta.env.PUBLIC_FIRE_IMAGERY_CROPS === "1") {
    void showPictures(part("pictures"), event, objectUrl).catch(() => { /* The page works without pictures. */ });
  }
  part("observations").hidden = false;
}

/** Show the facts of a large fire of a past season that has no page. The files of its month have them. */
async function showPast(board: HTMLElement, id: string) {
  const query = new URLSearchParams(location.search), month = query.get("month"), state = query.get("state") ?? "none";
  if (!isMonth(month)) return false;
  const areas = await pageAreas(dossierPublication), months = await openMonths(areas.version);
  const fire = months?.has(month) && (await months.fires(month, state)).find(item => item.id === id);
  if (!fire) return false;
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  const home = areas.index.states.find(place => place.lgd_code === fire.state);
  const district = home && (await areas.districts(home).catch(() => [])).find(place => place.lgd_code === fire.district);
  const title = "Possible fire" + (district ? ` in ${displayPlace(district.name)}` : "");
  part("title").textContent = title;
  document.title = `${title} | Open FIMRA`;
  part("place").textContent = [home && displayPlace(home.name), "Large possible fire", seenOver(fire.first, fire.last)].filter(Boolean).join(" · ");
  delete part("place").dataset.waiting;
  fillFacts(part("past-facts"), [["First seen", timeOf(fire.first)], ["Last seen", timeOf(fire.last)], ["Hotspots", formatCount(fire.hotspots)],
    ...(fire.most ? [["Most in one satellite pass", formatCount(fire.most)] as [string, string]] : []),
    ["Position", element("code", positionText(fire.at))], ["Fire ID", element("code", fire.id)]]);
  part<HTMLAnchorElement>("past-map").href = monthHref("map", month) + (home ? `#place=${placeKey(district ? { ...district, state_lgd_code: home.lgd_code } : home)}` : "");
  part("past").hidden = false;
  return true;
}

export function fireBoard(board: HTMLElement, requested: string) {
  board.hidden = false;
  let tries = 0;
  void loadPanel(board, "fire", async content => {
    const found = validId(requested) ? await findEvent(requested, tries++ > 0) : null;
    if (!found) {
      if (validId(requested) && await showPast(board, requested)) return;
      content.querySelector<HTMLElement>("[data-missing]")!.hidden = false;
      return;
    }
    show(board, found, requested);
    if (requested !== found.event.id) window.history.replaceState(null, "", firePageHref(found.event.id));
  });
}
