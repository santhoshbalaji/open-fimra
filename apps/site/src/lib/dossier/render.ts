import { statusPill } from "../../components/ui/icons";
import { firmsAcknowledgement, terrainCredit, terrainLicence, terrainNotice, wc } from "../credits";
import { formatCount, formatMeasurement } from "../numbers";
import { pageHref } from "../pages";
import { words } from "../portal/areas";
import { element, link, table } from "../portal/dom";
import { timeLabel } from "../timestamps";
import { dossierCopy as c } from "./copy";
import { findEvent, readLegacyOutline, readWeather, validId, type Credit, type EventSummary,
  type GroundReport, type Meteosat, type Outline, type Range, type Weather } from "./data";
import { imageryContent } from "./imagery";
import { opticalImagery } from "./optical";
import { outlineArea, outlinePanel } from "./outline";
import { fireLoadState, showPublicationTime, when } from "./view";

const value = (number?: number | null) => number == null ? c.unavailableValue : formatMeasurement(number);
const units = (number: number | null | undefined, unit: string) => number == null ? c.unavailableValue : `${value(number)} ${unit}`;
const range = ([first, last]: Range, unit: string) =>
  first === last ? units(first, unit) : `${value(first)}–${value(last)} ${unit}`;
const percent = (share: number) => share > 0 && share < .001 ? "<0.1%" : `${formatMeasurement(share * 100)}%`;
const bearing = ([start, span]: Range) =>
  span ? c.aspectRange(value(start), value((start + span) % 360)) : units(start, "°");

const isHeat = (event: EventSummary) => event.tier === "persistent_stationary_heat";

function facts(rows: [string, string | HTMLElement][]) {
  const list = element("dl", "", "dossier-facts");
  for (const [label, content] of rows) {
    const item = element("div");
    const data = element("dd");
    data.append(content);
    item.append(element("dt", label), data);
    list.append(item);
  }
  return list;
}

function section(title: string, ...nodes: HTMLElement[]) {
  const panel = element("section", "", "surface-card");
  panel.append(element("h2", title), ...nodes);
  return panel;
}

function heading(root: HTMLElement, event: EventSummary, merged: boolean) {
  const select = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const title = (isHeat(event) ? c.heatTitle : c.title)(event.district_name);
  select("[data-page-title]").textContent = title;
  document.title = `${title} · ${event.id} | Open FIMRA`;
  select("[data-fire-tier]").replaceWith(statusPill(c.tier[event.tier]));
  select(".dossier-id code").textContent = event.id;
  select("[data-dossier-place]").textContent = event.state_name ?? "";
  const latest = event.dossier?.history?.[0]?.recorded_at ?? event.last_seen;
  showPublicationTime(select("[data-dossier-as-of]"), latest, latest);
  const state = event.state_name;
  const district = event.district_name;
  const crumbs = select("nav[aria-label=Breadcrumb] ol");
  if (state && event.state_lgd_code) {
    const statePath = `${words(state).join("-") || "state"}-${event.state_lgd_code}`;
    const place = (name: string, path: string) => {
      const item = element("li");
      item.append(link(name, pageHref("places") + "?" + new URLSearchParams({ place: path })));
      crumbs.append(item);
    };
    place(state, statePath);
    if (district && event.district_lgd_code) {
      place(district, `${statePath}/${words(district).join("-") || "district"}-${event.district_lgd_code}`);
    }
  }
  root.querySelectorAll<HTMLElement>("[data-dossier-header]").forEach(node => { node.hidden = false; });
  const button = select<HTMLButtonElement>("[data-copy-id]");
  button.addEventListener("click", async () => {
    const feedback = select("[data-copy-feedback]");
    feedback.hidden = false;
    try {
      await navigator.clipboard.writeText(event.id);
      feedback.textContent = "Fire ID copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(select(".dossier-id code"));
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
      feedback.textContent = "Fire ID selected. Copy it using your device.";
    }
  });
  const notices = [merged ? c.merged : "", event.tier === "sighting" ? c.sighting : "", isHeat(event) ? c.heat : ""].filter(Boolean);
  const notice = select("[data-dossier-notice]");
  notice.textContent = notices.join(" ");
  notice.hidden = !notices.length;
}

function summary(root: HTMLElement, event: EventSummary, outline?: Outline | null, pending = false) {
  const tiles = root.querySelectorAll<HTMLElement>(".dossier-summary [data-kpi-value]");
  const passes = event.pass_count_by_sensor.VIIRS;
  tiles[0].replaceChildren(Object.assign(element("time", timeLabel(event.first_seen)), { dateTime: event.first_seen }));
  tiles[1].replaceChildren(Object.assign(element("time", timeLabel(event.last_seen)), { dateTime: event.last_seen }));
  tiles[2].textContent = formatCount(event.viirs_count);
  const scope = tiles[2].nextElementSibling!;
  if (passes != null) scope.textContent = `Over ${formatCount(passes)} VIIRS satellite ${passes === 1 ? "pass" : "passes"}`;
  const area = outline ? outlineArea(outline) : null;
  tiles[3].textContent = pending ? "Reading outline…" : area == null ? c.unavailableValue
    : area > 0 && area < .1 ? "<0.1 km²" : units(area, "km²");
  if (event.dossier?.overview_partial || event.footprint?.partial) tiles[3].nextElementSibling!.textContent = "Partial VIIRS pixel outlines";
}

function creditNote(item: Credit) {
  const group = element("div", "", "dossier-source");
  group.append(element("p", item.credit, "dossier-muted"));
  if (item.acknowledgement) group.append(element("p", item.acknowledgement, "dossier-muted"));
  if (item.changes) group.append(element("p", item.changes, "dossier-muted"));
  const links = element("div", "", "dossier-links");
  const urls = item.id === "lsasaf" ? [[c.meteosat.product, item.url], [c.meteosat.licence, item.license_url],
    [c.meteosat.disclaimer, item.disclaimer_url], [c.meteosat.consortium, item.consortium_url]]
    : item.id === "ghsl" ? [[c.settlementProduct, item.citation_url], [c.settlementMethod, item.methodology_url],
      [c.settlementLicence, item.license_url]] : [];
  for (const [label, url] of urls) if (label && url?.startsWith("https://")) links.append(link(label, url));
  if (links.childElementCount) group.append(links);
  return group;
}

function satellitePasses(event: EventSummary, path: string) {
  const detail = event.dossier;
  const panel = element("section", "", "surface-card dossier-passes");
  const heading = element("div", "", "dossier-section-heading");
  heading.append(element("h2", "Satellite passes"),
    element("p", "Heat output in MW · full table in the downloads", "dossier-muted"));
  panel.append(heading);

  const names: Record<string, string> = { SLSTR: "SLSTR", MODIS: "MODIS", VIIRS: "VIIRS" };
  const passKey = (date: string, satellite: string | null) => `${Date.parse(date)}:${satellite ?? ""}`;
  const hotspots = new Map((detail?.passes?.rows ?? []).map(row => [passKey(row.observed_at, row.satellite), row]));
  const rows = (detail?.frp?.rows ?? []).filter(row => Object.hasOwn(names, row.instrument)).map(row => {
    const key = passKey(row.observed_at, row.satellite);
    const pass = row.instrument === "VIIRS" ? hotspots.get(key) : undefined;
    if (pass) hotspots.delete(key);
    const count = pass?.viirs_count ?? (row.instrument === "VIIRS" && event.pass_count_by_sensor.VIIRS === 1 &&
      Date.parse(row.observed_at) === Date.parse(event.first_seen) ? event.viirs_count : null);
    const satellite = element("span", `${row.satellite} ${names[row.instrument]}`);
    satellite.append(element("small", row.product, "dossier-pass-product mono"));
    return { date: row.observed_at, satellite,
      count: count == null ? "—" : formatCount(count), median: row.median_mw, max: row.max_mw };
  });
  for (const pass of hotspots.values()) rows.push({
    date: pass.observed_at, satellite: element("span", pass.satellite ? `${pass.satellite} VIIRS` : "VIIRS"),
    count: formatCount(pass.viirs_count), median: null, max: null,
  });
  rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const measurement = (number: number | null) => number == null ? "—" : value(number);
  if (rows.length) {
    const view = table("Heat detections by satellite pass", ["Pass (IST)", c.satellite, "Hotspots", c.median, c.max],
      rows.map(row => [Object.assign(element("time", timeLabel(row.date)), { dateTime: row.date }),
        row.satellite, row.count, measurement(row.median), measurement(row.max)]), [2, 3, 4]);
    view.classList.add("dossier-pass-scroll");
    view.setAttribute("aria-describedby", "dossier-scroll-cue");
    const cue = element("p", "Scroll the table to see more columns.", "dossier-scroll-cue");
    cue.id = "dossier-scroll-cue";
    panel.append(cue, view);
  } else {
    const fallback = Object.entries(event.frp_by_sensor).flatMap(([instrument, series]) =>
      series.map(row => [`${row.satellite ?? ""} ${instrument}`.trim(), value(row.max), formatCount(row.count)]));
    panel.append(element("p", c.passesUnavailable, "dossier-inset"));
    if (fallback.length) panel.append(table(c.summaryFrp, [c.satellite, c.max, c.readings], fallback, [1, 2]));
  }

  const notes = element("div", "", "dossier-inset dossier-pass-notes");
  notes.append(element("p", "A satellite pass is one overflight. VIIRS passes over India a few times a day. Heat output (fire radiative power) measures how much heat a pixel gave off.", "dossier-muted"),
    element("p", c.frpLimit, "dossier-muted"));
  if (detail?.passes?.partial || detail?.frp?.partial) notes.append(element("p", c.recentPasses, "dossier-muted"));
  const coverage = detail?.coverage;
  const sky = coverage?.sky_counts;
  const notSeen = sky?.unknown ?? coverage?.delivered_no_detection ?? 0;
  const noData = coverage?.missed_or_not_delivered ?? 0;
  if (sky?.clear) notes.append(element("p", c.notSeenClear(formatCount(sky.clear), sky.clear === 1)));
  if (sky?.cloudy) notes.append(element("p", c.notSeenCloudy(formatCount(sky.cloudy), sky.cloudy === 1)));
  if (notSeen) notes.append(element("p", c.notSeen(formatCount(notSeen), notSeen === 1)));
  if (noData) notes.append(element("p", c.noData(formatCount(noData), noData === 1)));
  notes.append(element("p", sky ? c.skyCoverageLimit : c.coverageLimit, "dossier-muted"));

  const local = (detail?.credits ?? []).filter(credit => credit.credit !== firmsAcknowledgement &&
    !["lsasaf", "ghsl", "era5_land", "noaa_gfs"].includes(credit.id ?? "") &&
    !/^(ESA WorldCover|Copernicus DEM|Natural Earth)/.test(credit.dataset));
  if (local.length) {
    const credits = element("details", "", "reading-note");
    credits.append(element("summary", "Pass and location data sources"), ...local.map(creditNote));
    notes.append(credits);
  }
  const downloads = element("div", "", "dossier-inset dossier-downloads");
  downloads.append(element("span", "Download this fire", "dossier-muted"));
  if (event.footprint?.file === "outline.geojson") {
    const geojson = link(c.publishedOutline, path + "outline.geojson");
    geojson.className = "atlas-control";
    downloads.append(geojson);
  }
  const json = link(c.publishedRecord, path + "summary.json");
  json.className = "atlas-control";
  downloads.append(json, link("Revision history", "#revision-history"));
  panel.append(notes, downloads);
  return panel;
}

function landCover(event: EventSummary) {
  const panel = section("Land under the hotspots");
  const cover = event.dossier?.context?.land_cover_shares;
  const classes = Object.entries(c.landClasses).flatMap(([code, label]) => cover && cover[code] > 0
    ? [{ code, label, share: cover[code] }] : []).sort((a, b) => b.share - a.share);
  if (classes.length) {
    const list = element("ul", "", "dossier-land");
    for (const { code, label, share } of classes) {
      const row = element("li");
      const track = element("span", "", "dossier-land-track");
      track.setAttribute("aria-hidden", "true");
      const bar = element("span", "", code === "10" ? "is-tree" : "");
      bar.style.width = `${Math.min(100, share * 100)}%`;
      track.append(bar);
      row.append(element("span", label), track, element("span", percent(share)));
      list.append(row);
    }
    panel.append(list, element("p", c.landCoverSource, "dossier-muted"));
  } else {
    panel.append(element("p", c.landCoverUnavailable),
      facts([[c.treeShare, percent(event.tree_cover_share)]]));
  }
  const credit = element("p", "", "dossier-muted");
  const attribution = event.dossier?.credits.find(item => item.dataset.startsWith("ESA WorldCover"));
  if (attribution) credit.append(attribution.credit + " ");
  credit.append(link("ESA WorldCover data and licence", wc));
  panel.append(credit);
  return panel;
}

function terrainPanel(event: EventSummary) {
  const terrain = event.dossier?.context?.terrain;
  if (!terrain) return null;
  return section(c.terrain, facts([
    [c.elevation, terrain.elevation_m ? range(terrain.elevation_m, "m") : c.unavailableValue],
    [c.slope, terrain.slope_deg ? range(terrain.slope_deg, "°") : c.unavailableValue],
    [c.aspect, terrain.aspect_deg ? bearing(terrain.aspect_deg) : c.unavailableValue],
  ]), element("p", c.terrainSource, "dossier-muted"), Object.assign(link(terrainCredit, terrainLicence), { className: "dossier-muted" }),
  element("p", terrainNotice, "dossier-muted"));
}

function limits(event: EventSummary) {
  return isHeat(event)
    ? section(c.heatContext, element("p", c.contextLimit))
    : section(c.context, element("p", "A pass cannot show who started it or whether it kept burning between passes. Ground teams confirm fires; we do not."));
}

function settingEvidence(event: EventSummary) {
  const nearby = event.dossier?.fixed_heat;
  const band = event.dossier?.context?.settlement_band;
  const rows: [string, string][] = [];
  if (nearby) rows.push([c.fixedHeat, `${c.fixedHeatBands[nearby.band]}. ${c.fixedHeatSource}`]);
  let credit: Credit | undefined;
  if (!isHeat(event) && band && Object.hasOwn(c.settlementBands, band)) {
    rows.push([c.settlement, `${c.settlementBands[band]}. ${c.settlementSource}`]);
    credit = event.dossier?.credits.find(item => item.id === "ghsl");
  }
  if (!rows.length) return null;
  return section("Setting near the hotspots", element("p", c.contextLimit), facts(rows), ...(credit ? [creditNote(credit)] : []));
}

function progression(event: EventSummary) {
  const movement = event.dossier?.progression;
  const panel = section(c.progression);
  if (movement?.steps?.length) {
    const rows = movement.steps.map(step => {
      const interval = element("span", "", "dossier-interval");
      interval.append(when(step.from_at), when(step.to_at));
      return [interval, step.sector, `${value(step.bearing_deg[0])}°–${value(step.bearing_deg[1])}°`,
        range(step.distance_km, "km"), range(step.rate_km_per_day, "km/day")];
    });
    panel.append(table(c.progression, [c.interval, c.sector, c.bearing, c.distance, c.rate], rows, [2, 3, 4]));
    if (movement.partial) panel.append(element("p", c.recentProgression, "dossier-muted"));
  }
  panel.append(element("p", c.progressionLimit, "dossier-muted"));
  return panel;
}

function meteosat(series: Meteosat, credit?: Credit) {
  const m = c.meteosat;
  const readings = element("details", "", "dossier-meteosat");
  const rows = series.rows.map(row => [when(row.observed_at), formatCount(row.pixel_count),
    value(row.sum_mw), formatCount(row.missing_frp_count)]);
  readings.append(element("summary", m.readings), table(m.readings, [m.scan, m.pixels, m.power, m.missing], rows, [1, 2, 3]));
  if (series.partial) readings.append(element("p", m.partial, "dossier-muted"));
  return section(m.heading, statusPill(m.status), element("p", m.note),
    element("p", m.gaps, "dossier-muted"),
    facts([[m.first, when(series.first_detected_at)], [m.last, when(series.last_detected_at)],
      [m.total, formatCount(series.pixel_count)]]), readings, ...(credit ? [creditNote(credit)] : []));
}

function weatherPanel(weather?: Weather | null) {
  if (!weather || (!weather.sample_count && weather.rain_24h_mm == null && weather.rain_72h_mm == null)) return null;
  const { wind_speed_min_m_s: min, wind_speed_max_m_s: max, wind_from: from } = weather;
  const label = min == null || max == null ? c.unavailableValue : range([min, max], "m/s");
  const rows: [string, string | HTMLElement][] = [[c.wind, label],
    [c.windFrom, from ? bearing([from.start_deg, from.clockwise_span_deg]) : c.unavailableValue],
    [c.humidity, units(weather.rh_min_pct, "%")], [c.temperature, units(weather.temperature_max_c, "°C")],
    [c.rain24, units(weather.rain_24h_mm, "mm")], [c.rain72, units(weather.rain_72h_mm, "mm")]];
  if (weather.rain_end_at) rows.push([c.rainEnding, when(weather.rain_end_at)]);
  const source = weather.source === "era5_land" ? c.weatherEra5 : c.weatherSource;
  const credit = weather.source === "era5_land" && weather.credit ? ` ${weather.credit}` : "";
  const panel = section(c.weather, facts(rows), element("p", source + credit, "dossier-muted"));
  panel.classList.add("dossier-weather");
  return panel;
}

const verificationDate = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium", timeZone: "UTC",
});

function showGroundReports(panel: HTMLElement, reports: GroundReport[]) {
  if (!reports.length) return;
  const slot = section(c.groundReport);
  slot.classList.add("dossier-ground");
  for (const report of reports) {
    const statement = element("p", c.groundStatement(report.agency, c.groundOutcomes[report.outcome]));
    statement.append(Object.assign(element("time", verificationDate.format(new Date(report.verified_on))), {
      dateTime: report.verified_on,
    }));
    slot.append(statement);
    if (report.area_class) slot.append(element("p", c.groundArea(c.groundAreas[report.area_class])));
  }
  slot.append(element("p", c.groundMethods, "dossier-muted"));
  panel.prepend(slot);
}

function history(event: EventSummary) {
  const panel = section(c.history, facts([[c.tracking, event.tracking_version]]));
  panel.id = "revision-history";
  const rows = event.dossier?.history?.map(row =>
    [formatCount(row.revision), c.revisions[row.reason] ?? c.unavailableValue, when(row.recorded_at)]);
  if (rows?.length) panel.append(table(c.history, [c.revision, c.reason, c.recorded], rows, [0], { visuallyHideCaption: true }));
  else panel.append(facts([[c.revision, formatCount(event.revision)],
    [c.reason, c.revisions[event.revision_reason] ?? c.unavailableValue]]));
  return panel;
}

function missingSections(items: { name: string; description: string }[]) {
  const detail = element("details", "", "surface-card dossier-unavailable");
  detail.append(element("summary", `Not available for this fire yet (${formatCount(items.length)})`));
  const list = element("ul");
  for (const { name, description } of items) {
    const row = element("li");
    row.append(element("strong", name), element("p", description, "dossier-muted"));
    list.append(row);
  }
  detail.append(list);
  return detail;
}

function renderDossier(root: HTMLElement, record: NonNullable<Awaited<ReturnType<typeof findEvent>>>, requested: string) {
  const { event, path, weather: weatherRequest, reports, objectUrl } = record;
  const legacy = !event.dossier?.overview && !event.dossier?.overview_partial ? readLegacyOutline(path, event) : null;
  // Existing records may store only per-pass outlines or a separate combined outline.
  const combined = event.dossier?.overview;
  const panels = root.querySelector<HTMLElement>("[data-dossier-sections]")!;
  const grid = element("div", "", "dossier-evidence");
  const aside = element("div", "", "dossier-context");
  const extras = element("div", "", "dossier-extras");
  const unavailable = element("div");
  const context = limits(event);
  const loadingMap = legacy && !event.dossier?.passes?.rows.some(row => row.outline)
    ? root.querySelector<HTMLTemplateElement>("[data-outline-loading]")?.content.firstElementChild?.cloneNode(true) : undefined;
  const locator = outlinePanel(event, combined, loadingMap);
  const terrain = terrainPanel(event);
  const setting = settingEvidence(event);
  const after = element("div", "", "dossier-extras");
  const weather = event.dossier?.weather;
  const missing: { name: string; description: string }[] = [];
  heading(root, event, requested !== event.id);
  summary(root, event, combined, !!legacy);
  aside.append(landCover(event), context, unavailable);
  grid.append(locator, aside);
  panels.append(grid, satellitePasses(event, objectUrl), extras, after, history(event));
  if (setting) after.append(setting);
  if (terrain) after.append(terrain);
  if (!isHeat(event)) context.append(element("p", c.report, "dossier-muted"));

  if (event.dossier?.progression?.steps?.length) {
    extras.append(progression(event));
  } else if (!isHeat(event)) {
    const reason = event.dossier?.progression?.reason;
    missing.push({ name: c.progression, description: reason && Object.hasOwn(c.progressionReasons, reason)
      ? c.progressionReasons[reason] : c.progressionUnavailable });
  }
  const crops = import.meta.env.PUBLIC_FIRE_IMAGERY_CROPS === "1" && event.tier === "large"
    && event.dossier?.optical_imagery ? opticalImagery(event.dossier.optical_imagery, objectUrl) : null;
  const imagery = imageryContent(event.dossier?.imagery, crops);
  if (imagery) extras.append(section(c.imagery, imagery));
  else if (!isHeat(event)) missing.push({ name: c.imagery, description: c.imageryUnavailable });
  const series = event.dossier?.meteosat;
  if (event.tier === "large" && series) {
    const credit = event.dossier?.credits.find(item => item.id === "lsasaf");
    extras.prepend(meteosat(series, credit));
  }

  function updateUnavailable() {
    const disclosure = unavailable.querySelector("details");
    if (!missing.length) return;
    const next = missingSections(missing);
    next.open = disclosure?.open ?? false;
    unavailable.replaceChildren(next);
  }
  function updateWeather(data?: Weather | null) {
    const panel = weatherPanel(data);
    if (panel) extras.append(panel);
    else missing.unshift({ name: c.weather, description: c.weatherUnavailable });
    updateUnavailable();
  }

  updateUnavailable();
  const fetchingWeather = weather ? null : weatherRequest ?? readWeather(path, event.dossier);
  if (fetchingWeather) void fetchingWeather.then(updateWeather, () => updateWeather());
  else updateWeather(weather);

  if (legacy && !combined) void legacy.catch(() => null).then(outline => {
    summary(root, event, outline);
    if (loadingMap) locator.replaceWith(outlinePanel(event, outline));
  });
  void reports?.then(data => showGroundReports(extras, data));
  root.querySelector<HTMLElement>("[data-fire-content]")!.hidden = false;
}

export function showDossier(root: HTMLElement, requested: string) {
  if (!validId(requested)) {
    fireLoadState(root, "empty");
    return;
  }
  let request = 0;
  async function load(retry = false) {
    const current = ++request;
    const stopLoading = fireLoadState(root, "loading");
    try {
      const record = await findEvent(requested, retry);
      if (request !== current) return;
      if (!record) {
        fireLoadState(root, "empty");
        return;
      }
      renderDossier(root, record, requested);
      fireLoadState(root, null);
      if (requested !== record.event.id) {
        const address = new URL(location.href);
        address.searchParams.set("id", record.event.id);
        window.history.replaceState(null, "", address);
      }
    } catch {
      if (request === current) fireLoadState(root, "error");
    } finally {
      stopLoading();
    }
  }
  root.querySelectorAll("[data-async-retry], [data-fire-retry]").forEach(button =>
    button.addEventListener("click", () => void load(true)));
  return load();
}
