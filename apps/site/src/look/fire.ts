import { firmsAcknowledgement, terrainCredit, terrainLicence, terrainNotice, wc } from "../lib/credits";
import { dossierCopy as c } from "../lib/dossier/copy";
import { findEvent, readLegacyOutline, readWeather, validId, type EventSummary, type Outline, type Weather } from "../lib/dossier/data";
import { imageryContent } from "../lib/dossier/imagery";
import { extent, fireMapHref, locator, outlineArea } from "../lib/dossier/outline";
import { missedPasses, passRows, type PassRow } from "../lib/dossier/passes";
import { creditNote, firePlaces, history, isHeat, meteosat, percent, progression, range, settingEvidence,
  showGroundReports, units } from "../lib/dossier/render";
import { formatCount } from "../lib/numbers";
import { firePageHref } from "../lib/pages";
import { dossierPublication } from "../lib/fire-map/config";
import { displayPlace, pageAreas } from "../lib/portal/areas";
import { element, link } from "../lib/portal/dom";
import { loadPanel } from "../lib/portal/panels";
import { dayAndTime, timeLabel } from "../lib/timestamps";
import { ago } from "./cutoff";
import { showForecast } from "./forecast";
import { nearestHospitals } from "./hospitals";
import { copyText } from "./copy";
import { showPictures } from "./pictures";
import { mapsAppHref, middleOf, positionText } from "./position";
import { bindBackground } from "./map/background";
import { openPicture, scaleBar } from "./map/picture";
import { roomAround } from "./map/view";
import { fold, foldSection } from "./fold";
import { directions } from "./numbers";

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

const polygons = (shape: Outline) => shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;

/** Give the position of a fire, and ways to take it to another app or person. */
function showPosition(part: HTMLElement, position: readonly [number, number], title: string, event: EventSummary) {
  const status = part.querySelector<HTMLElement>("[data-copied]")!;
  const text = positionText(position);
  const address = new URL(firePageHref(event.id), location.href).href;
  const message = `${title}${event.state_name ? ", " + displayPlace(event.state_name) : ""}. Last seen by satellite ${timeLabel(event.last_seen)}. `
    + `Not confirmed. Position ${text}.`;
  part.querySelector<HTMLAnchorElement>("[data-maps-app]")!.href = mapsAppHref(position, navigator.userAgent);
  part.querySelector<HTMLButtonElement>("[data-copy-position]")!.onclick = () => void copyText(text, status, "Position copied.");
  part.querySelector<HTMLButtonElement>("[data-share]")!.onclick = () => {
    if (!navigator.share) return void copyText(`${message} ${address}`, status, "Details and link copied.");
    // Closing the share sheet also rejects, and needs no message.
    navigator.share({ title, text: message, url: address }).catch(() => {});
  };
  part.hidden = false;
}

/** Draw every outline at first, and one pass when it is chosen. */
function showPicture(side: HTMLElement, passes: PassRow[], heat: boolean, combined?: Outline | null) {
  const single = passes.flatMap(pass => pass.outline ?? []);
  const shapes = combined ? [combined] : single;
  const bounds = extent([...shapes, ...single]);
  const frame = side.querySelector<HTMLAnchorElement>("[data-picture-link]")!;
  const note = side.querySelector<HTMLElement>("[data-picture-note]")!;
  const credit = side.querySelector<HTMLElement>("[data-picture-credit]")!;
  note.hidden = credit.hidden = !bounds;
  if (!bounds) {
    frame.replaceChildren(element("p", "The outline is unavailable for this fire.", "note"));
    return null;
  }
  const [west, south, east, north] = bounds;
  // An older record draws again when its outline arrives. Each drawing has its own holder, so a late one never covers the newest.
  const holder = element("div", "", "holder");
  frame.replaceChildren(holder);
  frame.href = fireMapHref((west + east) / 2, (south + north) / 2, Math.max(.1, (east - west) * 1.7));
  let chosen: PassRow | undefined;
  let draw = () => {};

  async function start() {
    const areas = await pageAreas(dossierPublication);
    const picture = openPicture(holder, { files: await areas.version.indiaMap(), bounds: roomAround([[west, south], [east, north]]) });
    draw = () => picture.show({ outline: (chosen?.outline ? [chosen.outline] : shapes).flatMap(polygons), steady: heat });
    draw();
    await picture.ready;
    if (!holder.isConnected) return;
    const { label, width } = scaleBar(picture.frame());
    const bar = element("span", label, "scale");
    const line = element("i");
    line.style.inlineSize = `${width}px`;
    bar.append(line);
    holder.append(bar);
    const control = side.querySelector<HTMLElement>("[data-background]");
    if (control) bindBackground(control, picture, credit);
  }
  void start().catch(() => {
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
  return { map: frame.href, show(pass?: PassRow) { chosen = pass; draw(); } };
}

function showPasses(section: HTMLElement, passes: PassRow[], show?: (pass?: PassRow) => void) {
  const list = section.querySelector("ul")!;
  const more = section.querySelector<HTMLButtonElement>("[data-more]")!;
  const rows = passes.map(pass => {
    const name = element("span");
    const strongest = pass.max == null ? "" : ` · up to ${units(pass.max, "MW")}`;
    name.append(timeOf(pass.date), element("small", pass.satellite + strongest));
    const canShow = Boolean(show && pass.outline);
    const row = element(canShow ? "button" : "div");
    row.append(name);
    if (pass.count != null) {
      const count = element("b", formatCount(pass.count));
      count.append(element("span", pass.count === 1 ? " hotspot" : " hotspots", "sr-only"));
      row.append(count);
    }
    if (canShow) {
      (row as HTMLButtonElement).type = "button";
      row.setAttribute("aria-pressed", "false");
      row.addEventListener("click", () => {
        const chosen = row.getAttribute("aria-pressed") !== "true";
        for (const button of list.querySelectorAll("button")) button.setAttribute("aria-pressed", "false");
        row.setAttribute("aria-pressed", String(chosen));
        show!(chosen ? pass : undefined);
      });
    }
    const item = element("li");
    item.append(row);
    return item;
  });
  const first = 8;
  list.replaceChildren(...rows.slice(0, first));
  more.textContent = `See all ${formatCount(rows.length)} passes`;
  more.hidden = rows.length <= first;
  more.onclick = () => {
    list.append(...rows.slice(first));
    more.hidden = true;
    rows[first].querySelector("button")?.focus();
  };
  section.hidden = !rows.length;
}

/** List the passes since the last sighting that did not see the fire, newest first. */
function showNotSeen(part: HTMLElement, passes: [string, string][] = []) {
  const days = new Map<string, HTMLElement[]>();
  for (const [date, satellite] of [...passes].sort((a, b) => Date.parse(b[0]) - Date.parse(a[0]))) {
    const [day, time] = dayAndTime(date);
    const pass = element("span");
    pass.append(Object.assign(element("time", time), { dateTime: date }), ` ${satellite}`);
    days.set(day, [...days.get(day) ?? [], pass]);
  }
  part.hidden = !days.size;
  if (part.hidden) return;
  const list = element("dl", "", "facts not-seen");
  fillFacts(list, [...days].map(([day, seen]) => {
    const value = element("span");
    value.append(...seen);
    return [day, value];
  }));
  part.replaceChildren(fold("Passes that did not see it",
    element("p", "These satellites passed after the fire was last seen, and sent no hotspot here. Times are in IST."), list));
}

function landFacts(event: EventSummary) {
  const { land_cover_shares: cover, terrain } = event.dossier?.context ?? {};
  const rows: [string, string][] = Object.entries(c.landClasses).flatMap(([code, label]) =>
    cover && cover[code] > 0 ? [{ label, share: cover[code] }] : [])
    .sort((a, b) => b.share - a.share).slice(0, 3).map(({ label, share }) => [label, percent(share)]);
  if (!rows.length) rows.push([c.treeShare, percent(event.tree_cover_share)]);
  if (terrain?.elevation_m) rows.push(["Height", range(terrain.elevation_m, "m")]);
  if (terrain?.slope_deg) rows.push(["Slope", range(terrain.slope_deg, "°").replace(" °", "°")]);
  if (terrain?.aspect_deg) rows.push(["Slope faces", directions(...terrain.aspect_deg)]);
  return rows;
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
  if (!found || !near.length) return;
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
}

/** The record keeps metres per second. The page shows one unit for wind. */
const kmh = (speed: number) => Math.round(speed * 3.6);

function showWeather(board: HTMLElement, weather?: Weather | null) {
  const list = board.querySelector<HTMLElement>("[data-weather]")!;
  const source = board.querySelector<HTMLElement>("[data-weather-source]")!;
  if (!weather || (!weather.sample_count && weather.rain_24h_mm == null && weather.rain_72h_mm == null)) {
    source.textContent = "No weather record for this fire yet.";
    return;
  }
  const { wind_speed_min_m_s: low, wind_speed_max_m_s: high, wind_from: from } = weather;
  fillFacts(list, [
    [c.wind, low == null || high == null ? c.unavailableValue : range([kmh(low), kmh(high)], "km/h")],
    [c.windFrom, from ? directions(from.start_deg, from.clockwise_span_deg) : c.unavailableValue],
    ["Lowest humidity", units(weather.rh_min_pct, "%").replace(" %", "%")],
    [c.temperature, units(weather.temperature_max_c, "°C")],
    ["Rain, 24 hours", units(weather.rain_24h_mm, "mm")], ["Rain, 72 hours", units(weather.rain_72h_mm, "mm")],
  ]);
  source.textContent = weather.source === "era5_land" ? `${c.weatherEra5} ${weather.credit ?? ""}` : c.weatherSource;
}

function record(event: EventSummary, objectUrl: string) {
  const rows: HTMLElement[] = [];
  const detail = event.dossier;
  const setting = settingEvidence(event);
  if (setting) rows.push(foldSection(setting));
  if (detail?.progression?.steps?.length) rows.push(foldSection(progression(event)));
  if (event.tier === "large" && detail?.meteosat) {
    rows.push(foldSection(meteosat(detail.meteosat, detail.credits.find(item => item.id === "lsasaf"))));
  }
  const imagery = imageryContent(detail?.imagery);
  if (imagery) rows.push(fold("Daily pictures from NASA", imagery));

  const files = element("p", "", "links");
  files.append(link("Event record (JSON)", objectUrl + "summary.json"));
  if (event.footprint?.file === "outline.geojson") files.append(link("Outline (GeoJSON)", objectUrl + "outline.geojson"));
  rows.push(fold("Download", files, element("p", "CC BY 4.0. Keep the source credits.")));

  const changes = history(event);
  changes.querySelector("h2")!.textContent = "Changes to this record";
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
  const size = { sighting: "Seen once", tracked: "Tracked fire", large: "Large fire", persistent_stationary_heat: "Heat at the same place" };
  const place = part("place");
  place.replaceChildren();
  if (state) place.append(inline(displayPlace(state.name), state.href), " · ");
  else if (event.state_name) place.append(displayPlace(event.state_name) + " · ");
  place.append(size[event.tier]);

  const recent = Date.now() - Date.parse(event.last_seen) < 60 * 86_400_000;
  part("ago").textContent = recent ? ago(event.last_seen) : timeLabel(event.last_seen).split(",")[0];
  const notice = part("notice");
  notice.textContent = [requested !== event.id ? c.merged : "", event.tier === "sighting" ? c.sighting : "", isHeat(event) ? c.heat : ""]
    .filter(Boolean).join(" ");
  notice.hidden = !notice.textContent;

  const passes = passRows(event);
  const count = Object.values(event.pass_count_by_sensor).reduce((sum, value) => sum + (value ?? 0), 0);
  function showFacts(outline?: Outline | null) {
    const rows: [string, string | HTMLElement][] = [
      ["First seen", timeOf(event.first_seen)], ["Last seen", timeOf(event.last_seen)],
      ["Seen on", `${formatCount(count)} satellite ${count === 1 ? "pass" : "passes"}`],
      ["Hotspots", formatCount(event.viirs_count)],
    ];
    if (outline) {
      const area = outlineArea(outline);
      rows.push(["Area of the satellite pixels", area > 0 && area < .1 ? "Under 0.1 sq km" : units(area, "sq km")]);
    }
    const shape = passes.find(pass => pass.outline)?.outline ?? outline;
    const position = shape && middleOf(polygons(shape));
    if (position) {
      rows.push(["Position", element("code", positionText(position))]);
      showPosition(part("position"), position, title, event);
      if (Date.now() - Date.parse(event.last_seen) < 7 * 86_400_000 && !isHeat(event)) {
        void pageAreas(dossierPublication).then(({ version }) => version.forecastAt(...position))
          .then(forecast => showForecast(board, forecast), () => { /* The section stays hidden. */ });
        void showHospitals(part("hospitals"), position, event.state_lgd_code).catch(() => { /* The section stays hidden. */ });
      }
    }
    rows.push(["Fire ID", element("code", event.id)]);
    fillFacts(part("facts"), rows);
  }
  function showOutline(outline?: Outline | null) {
    const picture = showPicture(part("picture-side"), passes, isHeat(event), outline);
    if (picture) board.querySelector<HTMLAnchorElement>("[data-map]")!.href = picture.map;
    showFacts(outline);
    showPasses(part("passes"), passes, picture?.show);
  }
  const combined = event.dossier?.overview;
  showOutline(combined);
  // Older records keep the combined outline in a file of its own.
  if (!combined && !event.dossier?.overview_partial) {
    void readLegacyOutline(path, event)?.then(outline => { if (outline) showOutline(outline); }).catch(() => { /* The page already says the outline is unavailable. */ });
  }
  if (district) {
    const more = board.querySelector<HTMLAnchorElement>("[data-district]")!;
    more.textContent = `See ${displayPlace(district.name)} district`;
    more.href = district.href;
    more.hidden = false;
  }
  const missed = missedPasses(event.dossier?.coverage);
  const line = part("missed");
  line.textContent = missed.length ? missed.join(". ") + ". " + (event.dossier?.coverage?.sky_counts ? c.skyCoverageLimit : c.coverageLimit) : "";
  line.hidden = !missed.length;
  showNotSeen(part("not-seen"), event.dossier?.coverage?.not_seen_passes);

  fillFacts(part("land"), landFacts(event));
  void showForest(part("forest"), event.id).catch(() => { /* The part stays hidden. */ });
  const weather = event.dossier?.weather;
  if (weather) showWeather(board, weather);
  else void Promise.resolve(found.weather ?? readWeather(path, event.dossier))
    .then(data => showWeather(board, data), () => showWeather(board));
  part("record").replaceChildren(...record(event, objectUrl));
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

export function fireBoard(board: HTMLElement, requested: string) {
  board.hidden = false;
  let tries = 0;
  void loadPanel(board, "fire", async content => {
    const found = validId(requested) ? await findEvent(requested, tries++ > 0) : null;
    if (!found) {
      content.querySelector<HTMLElement>("[data-missing]")!.hidden = false;
      return;
    }
    show(board, found, requested);
    if (requested !== found.event.id) window.history.replaceState(null, "", firePageHref(found.event.id));
  });
}
