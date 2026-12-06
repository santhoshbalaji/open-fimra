import { svgIcon, type IconName } from "../../components/ui/icons";
import { formatCount, formatMeasurement } from "../numbers";
import { pageHref } from "../pages";
import { element, link, table } from "../portal/dom";
import { snapshotLabel } from "../timestamps";
import { dossierCopy as c } from "./copy";
import { findEvent, readLegacyOutline, readWeather, validId, type EventSummary, type GroundReport, type Meteosat, type Range, type Sensor, type Weather } from "./data";
import { imageryContent } from "./imagery";
import { opticalImagery } from "./optical";
import { outlinePanel } from "./outline";

const value = (number?: number | null) => number == null ? c.unavailableValue : formatMeasurement(number);
const units = (number: number | null | undefined, unit: string) => number == null ? c.unavailableValue : `${value(number)} ${unit}`;
const range = ([first, last]: Range, unit: string) =>
  first === last ? units(first, unit) : `${value(first)}–${value(last)} ${unit}`;
const percent = (share: number) => units(share * 100, "%");
const when = (date: string) => Object.assign(element("time", snapshotLabel(date)), { dateTime: date });
const bearing = ([start, span]: Range) =>
  span ? c.aspectRange(value(start), value((start + span) % 360)) : units(start, "°");

const instruments: Record<Sensor, string> = { VIIRS: "VIIRS", MODIS: "MODIS", SLSTR: "Sentinel-3 SLSTR" };
const sources: Record<string, string> = { firms: "NASA FIRMS", noaa_nodd: "NOAA NODD", cdse: "Copernicus" };

function facts(rows: [string, string | HTMLElement][], className = "dossier-facts") {
  const list = element("dl", "", className);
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

function badge(icon: IconName | "", text: string, className = "") {
  const label = element("span", "", `status-pill ${className}`);
  const mark = element("span");
  if (icon) mark.append(svgIcon(icon));
  mark.setAttribute("aria-hidden", "true");
  label.append(mark, element("span", text));
  return label;
}

const isHeat = (event: EventSummary) => event.tier === "persistent_stationary_heat";

function header(event: EventSummary, title: string, merged: boolean) {
  const sighting = event.tier === "sighting";
  const block = element("header", "", "dossier-header");
  const badges = element("div", "", "dossier-badges");
  const { key, count } = event.status;
  const status = key === "fireEvent.seenLastPass" ? badge("check", c.seen)
    : key.startsWith("firePass.notSeenClear.") ? badge("info", c.notSeenClear(formatCount(count), count === 1))
    : key.startsWith("firePass.notSeenCloudy.") ? badge("cloud", c.notSeenCloudy(formatCount(count), count === 1), "dossier-unknown")
    : key.startsWith("firePass.notSeen.") ? badge("cloud", c.notSeen(formatCount(count), count === 1), "dossier-unknown")
    : key.startsWith("firePass.noData.") ? badge("info", c.noData(formatCount(count), count === 1), "dossier-unknown")
    : badge("info", c.statusUnknown);
  badges.append(badge("info", c.tier[event.tier]), status);
  const place = [event.state_name, event.district_name ? null : c.districtUnknown,
    event.district_lgd_code && `${c.lgdCode} ${event.district_lgd_code}`].filter(Boolean).join(" · ");
  const hours = (Date.parse(event.last_seen) - Date.parse(event.first_seen)) / 3_600_000;
  const measures: [string, string | HTMLElement][] = [[c.first, when(event.first_seen)]];
  if (!sighting) measures.push([c.last, when(event.last_seen)], [c.span, c.hours(formatMeasurement(Math.max(0, hours)))]);
  measures.push([c.detections, formatCount(event.viirs_count)],
    [c.passCount, event.pass_count_by_sensor.VIIRS == null ? c.unavailableValue : formatCount(event.pass_count_by_sensor.VIIRS)]);
  if (merged) block.append(element("p", c.merged, "dossier-note"));
  const heading = element("h1", title.slice(0, title.lastIndexOf(" · ")));
  const identifier = element("code", event.id, "mono");
  const metadata = element("div", "", "dossier-id");
  metadata.append(identifier);
  if (navigator.clipboard?.writeText) {
    const copy = element("button", "Copy");
    copy.type = "button";
    copy.setAttribute("aria-label", "Copy fire ID");
    const feedback = element("span");
    feedback.setAttribute("role", "status");
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(event.id);
        feedback.textContent = "Copied";
      } catch {
        feedback.textContent = "Select the ID to copy it.";
      }
    });
    metadata.append(copy, feedback);
  }
  block.append(badges, heading, metadata);
  if (place) block.append(element("p", place, "dossier-muted"));
  block.append(facts(measures, "dossier-measures"));
  if (sighting || isHeat(event)) block.append(element("p", sighting ? c.sighting : c.heat));
  return block;
}

function sensor(name: Sensor) {
  const label = element("span", instruments[name], "dossier-sensor");
  const icon = element("span");
  icon.dataset.sensor = name;
  icon.setAttribute("aria-hidden", "true");
  label.prepend(icon);
  return label;
}

function timeline(event: EventSummary) {
  const detail = event.dossier;
  const panel = section(c.passes);
  if (detail?.passes?.rows.length) {
    const rows = detail.passes.rows.map(pass =>
      [when(pass.observed_at), pass.satellite ?? c.unavailableValue, formatCount(pass.viirs_count)]);
    panel.append(table(c.passes, [c.pass, c.satellite, c.detections], rows));
    if (detail.passes.partial) panel.append(element("p", c.recentPasses, "dossier-muted"));
  } else {
    panel.append(element("p", c.passesUnavailable));
  }
  const coverage = detail?.coverage;
  const sky = coverage?.sky_counts;
  const notSeen = sky?.unknown ?? coverage?.delivered_no_detection ?? 0;
  const noData = coverage?.missed_or_not_delivered ?? 0;
  if (sky?.clear) panel.append(element("p", c.notSeenClear(formatCount(sky.clear), sky.clear === 1), "dossier-note"));
  if (sky?.cloudy) panel.append(element("p", c.notSeenCloudy(formatCount(sky.cloudy), sky.cloudy === 1), "dossier-note dossier-unknown"));
  if (notSeen) panel.append(element("p", c.notSeen(formatCount(notSeen), notSeen === 1), "dossier-note dossier-unknown"));
  if (noData) panel.append(element("p", c.noData(formatCount(noData), noData === 1), "dossier-note dossier-unknown"));
  panel.append(element("p", sky ? c.skyCoverageLimit : c.coverageLimit, "dossier-muted"));
  return panel;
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
    panel.append(table(c.progression, [c.interval, c.sector, c.bearing, c.distance, c.rate], rows));
    if (movement.partial) panel.append(element("p", c.recentProgression, "dossier-muted"));
  } else {
    panel.append(element("p", c.progressionUnavailable));
    if (movement?.reason && Object.hasOwn(c.progressionReasons, movement.reason)) {
      panel.append(element("p", c.progressionReasons[movement.reason]));
    }
  }
  panel.append(element("p", c.progressionLimit, "dossier-muted"));
  return panel;
}

function frp(event: EventSummary) {
  const title = isHeat(event) ? c.heatFrp : c.frp;
  const panel = section(title);
  const detail = event.dossier?.frp;
  const polar = detail?.rows.filter(row => Object.hasOwn(instruments, row.instrument)) ?? [];
  if (polar.length) {
    const includeSum = polar.some(row => row.sum_mw != null);
    const rows = polar.map(row => [when(row.observed_at), sensor(row.instrument), row.satellite, row.product,
      sources[row.source] ?? c.unavailableValue, value(row.median_mw), value(row.max_mw),
      ...(includeSum ? [value(row.sum_mw)] : []), formatCount(row.valid_count), formatCount(row.missing_count)]);
    panel.append(table(title, [c.pass, c.sensor, c.satellite, c.product, c.source, c.median, c.max,
      ...(includeSum ? [c.sum] : []), c.readings, c.missingReadings], rows));
    if (detail?.partial) panel.append(element("p", c.recentFrp, "dossier-muted"));
  } else {
    const rows = (Object.keys(instruments) as Sensor[]).flatMap(instrument =>
      (event.frp_by_sensor[instrument] ?? []).map(row => [sensor(instrument), row.satellite ?? c.unavailableValue,
        row.product ?? c.unavailableValue, sources[row.source] ?? c.unavailableValue, value(row.max), formatCount(row.count)]));
    if (rows.length) panel.append(table(c.summaryFrp, [c.sensor, c.satellite, c.product, c.source, c.max, c.readings], rows));
    else panel.append(element("p", c.frpUnavailable));
  }
  panel.append(element("p", c.frpLimit, "dossier-muted"));
  return panel;
}

function meteosat(series: Meteosat) {
  const m = c.meteosat;
  const readings = element("details", "", "dossier-meteosat");
  const rows = series.rows.map(row => [when(row.observed_at), formatCount(row.pixel_count),
    value(row.sum_mw), formatCount(row.missing_frp_count)]);
  readings.append(element("summary", m.readings), table(m.readings, [m.scan, m.pixels, m.power, m.missing], rows));
  if (series.partial) readings.append(element("p", m.partial, "dossier-muted"));
  return section(m.heading, badge("", m.status, "dossier-meteosat-badge"), element("p", m.note),
    element("p", m.gaps, "dossier-muted"),
    facts([[m.first, when(series.first_detected_at)], [m.last, when(series.last_detected_at)],
      [m.total, formatCount(series.pixel_count)]]), readings);
}

function setting(event: EventSummary) {
  const panel = section(c.setting);
  const terrain = event.dossier?.context?.terrain;
  const cover = event.dossier?.context?.land_cover_shares;
  const grid = element("div", "", "dossier-setting");
  const terrainBlock = element("div");
  terrainBlock.append(element("h3", c.terrain));
  if (terrain) {
    terrainBlock.append(facts([
      [c.elevation, terrain.elevation_m ? range(terrain.elevation_m, "m") : c.unavailableValue],
      [c.slope, terrain.slope_deg ? range(terrain.slope_deg, "°") : c.unavailableValue],
      [c.aspect, terrain.aspect_deg ? bearing(terrain.aspect_deg) : c.unavailableValue],
    ]), element("p", c.terrainSource, "dossier-muted"));
  } else terrainBlock.append(element("p", c.terrainUnavailable));
  const land = element("div");
  land.append(element("h3", c.landCover));
  if (cover) {
    const list = facts(Object.entries(c.landClasses).map(([code, name]) =>
      [name, typeof cover[code] === "number" ? percent(cover[code]) : c.unavailableValue]));
    land.append(list, element("p", c.landCoverSource, "dossier-muted"));
  } else {
    land.append(facts([[c.treeShare, percent(event.tree_cover_share)]]), element("p", c.landCoverUnavailable, "dossier-muted"));
  }
  grid.append(terrainBlock, land);
  panel.append(grid);
  return panel;
}

function showWeather(block: HTMLElement, weather?: Weather | null) {
  const heading = element("h3", c.weather);
  if (!weather || (!weather.sample_count && weather.rain_24h_mm == null && weather.rain_72h_mm == null)) {
    block.replaceChildren(heading, element("p", c.weatherUnavailable));
    return;
  }
  const { wind_speed_min_m_s: min, wind_speed_max_m_s: max, wind_from: from } = weather;
  const label = min == null || max == null ? c.unavailableValue : range([min, max], "m/s");
  const rows: [string, string | HTMLElement][] = [[c.wind, label],
    [c.windFrom, from ? bearing([from.start_deg, from.clockwise_span_deg]) : c.unavailableValue],
    [c.humidity, units(weather.rh_min_pct, "%")], [c.temperature, units(weather.temperature_max_c, "°C")],
    [c.rain24, units(weather.rain_24h_mm, "mm")], [c.rain72, units(weather.rain_72h_mm, "mm")]];
  if (weather.rain_end_at) rows.push([c.rainEnding, when(weather.rain_end_at)]);
  const source = weather.source === "era5_land" ? c.weatherEra5 : c.weatherSource;
  const credit = weather.source === "era5_land" && weather.credit ? ` ${weather.credit}` : "";
  block.replaceChildren(heading, facts(rows), element("p", source + credit, "dossier-muted"));
}

function context(event: EventSummary) {
  const panel = section(isHeat(event) ? c.heatContext : c.context, element("p", c.contextLimit));
  const nearby = event.dossier?.fixed_heat;
  const tree = event.dossier?.context?.land_cover_shares?.["10"];
  const band = event.dossier?.context?.settlement_band;
  const factsList = element("ul", "", "dossier-checklist");
  const rows = [[c.landCover, tree == null ? c.landCoverUnavailable : c.contextTreeCover(percent(tree))],
    [c.localCalendar, c.comparisonUnavailable],
    [c.nearby, c.comparisonUnavailable], [c.earlier, c.comparisonUnavailable],
    [c.fixedHeat, nearby ? `${c.fixedHeatBands[nearby.band]}. ${c.fixedHeatSource}` : c.fixedHeatUnavailable]];
  if (!isHeat(event) && band && Object.hasOwn(c.settlementBands, band)) {
    rows.push([c.settlement, `${c.settlementBands[band]}. ${c.settlementSource}`]);
  }
  for (const [heading, body] of rows) {
    const item = element("li");
    item.append(element("strong", heading), element("p", body));
    factsList.append(item);
  }
  panel.append(factsList);
  return panel;
}

const verificationDate = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium", timeZone: "UTC",
});

function showGroundReports(panel: HTMLElement, reports: GroundReport[]) {
  if (!reports.length) return;
  const slot = element("div", "", "dossier-ground");
  slot.append(element("h3", c.groundReport));
  for (const report of reports) {
    const statement = element("p", c.groundStatement(report.agency, c.groundOutcomes[report.outcome]));
    statement.append(Object.assign(element("time", verificationDate.format(new Date(report.verified_on))), {
      dateTime: report.verified_on,
    }));
    slot.append(statement);
    if (report.area_class) slot.append(element("p", c.groundArea(c.groundAreas[report.area_class])));
  }
  slot.append(element("p", c.groundMethods, "dossier-muted"));
  panel.append(slot);
}

function history(event: EventSummary, path: string) {
  const panel = section(c.history, facts([[c.tracking, event.tracking_version]]));
  const rows = event.dossier?.history.map(row =>
    [formatCount(row.revision), c.revisions[row.reason] ?? c.unavailableValue, when(row.recorded_at)]);
  if (rows?.length) panel.append(table(c.history, [c.revision, c.reason, c.recorded], rows));
  else panel.append(facts([[c.revision, formatCount(event.revision)],
    [c.reason, c.revisions[event.revision_reason] ?? c.unavailableValue]]));
  const downloads = element("div", "", "dossier-links");
  downloads.append(link(c.publishedRecord, path + "summary.json"));
  if (event.footprint?.file === "outline.geojson") downloads.append(link(c.publishedOutline, path + "outline.geojson"));
  panel.append(downloads);
  return panel;
}

function credits(event: EventSummary) {
  const panel = section(c.credits, element("p", c.openFIMRA));
  for (const item of event.dossier?.credits ?? []) {
    if (item.id === "lsasaf" && (event.tier !== "large" || !event.dossier?.meteosat)) continue;
    const group = element("div");
    group.append(element("h3", item.dataset), element("p", item.credit));
    if (item.id === "lsasaf") {
      if (item.acknowledgement) group.append(element("p", item.acknowledgement));
      if (item.changes) group.append(element("p", item.changes));
      const m = c.meteosat;
      const links = element("div", "", "dossier-links");
      for (const [label, url] of [[m.product, item.url], [m.licence, item.license_url],
        [m.disclaimer, item.disclaimer_url], [m.consortium, item.consortium_url]]) {
        if (label && url?.startsWith("https://")) links.append(link(label, url));
      }
      group.append(links);
    }
    if (item.id === "ghsl") {
      const links = element("div", "", "dossier-links");
      if (item.citation_url?.startsWith("https://")) links.append(link(c.settlementProduct, item.citation_url));
      if (item.methodology_url?.startsWith("https://")) links.append(link(c.settlementMethod, item.methodology_url));
      if (item.license_url?.startsWith("https://")) links.append(link(c.settlementLicence, item.license_url));
      group.append(links);
    }
    panel.append(group);
  }
  panel.append(link(c.rights, pageHref("data") + "#rights"));
  if (!isHeat(event)) panel.append(element("p", c.report));
  return panel;
}

export async function showDossier(root: HTMLElement) {
  const status = root.querySelector<HTMLElement>("[data-dossier-status]")!;
  const requested = new URLSearchParams(location.search).get("id");
  if (!validId(requested)) {
    status.textContent = requested === null ? c.missingId : c.missing;
    return;
  }
  status.textContent = c.loading;
  try {
    const record = await findEvent(requested);
    if (!record) {
      status.textContent = c.missing;
      return;
    }
    const { event, path, weather: weatherRequest, reports, objectUrl } = record;
    const title = (isHeat(event) ? c.heatTitle : c.title)(event.district_name, event.id);
    const headerBlock = header(event, title, requested !== event.id);
    const panels = element("div", "", "dossier-panels");
    const evidence = element("div", "", "dossier-column");
    const contextColumn = element("div", "", "dossier-column");
    if (event.tier !== "sighting") {
      const legacy = event.dossier ? null : await readLegacyOutline(path, event)?.catch(() => null);
      evidence.append(section(c.outlines, outlinePanel(event, legacy)), timeline(event));
    }
    if (event.tier === "large") evidence.append(progression(event));
    evidence.append(frp(event));
    if (event.tier === "large" && event.dossier?.meteosat) evidence.append(meteosat(event.dossier.meteosat));
    const settingPanel = setting(event);
    const weather = element("div", "", "dossier-weather");
    showWeather(weather, event.dossier?.weather);
    if (!event.dossier?.weather) {
      void (weatherRequest ?? readWeather(path, event.dossier))?.then(data => showWeather(weather, data)).catch(() => {});
    }
    settingPanel.append(weather);
    const contextPanel = context(event);
    contextColumn.append(settingPanel, contextPanel);
    void reports?.then(data => showGroundReports(contextPanel, data));
    panels.append(evidence, contextColumn);
    const crops = import.meta.env.PUBLIC_FIRE_IMAGERY_CROPS === "1" && event.tier === "large"
      && event.dossier?.optical_imagery ? opticalImagery(event.dossier.optical_imagery, objectUrl) : null;
    const imagery = event.tier === "tracked" || event.tier === "large"
      ? [section(c.imagery, imageryContent(event.dossier?.imagery, crops))] : [];
    root.replaceChildren(headerBlock, panels, ...imagery, history(event, objectUrl), credits(event));
    document.title = `${title} | Open FIMRA`;
    if (requested !== event.id) {
      const location = new URL(window.location.href);
      location.searchParams.set("id", event.id);
      window.history.replaceState(null, "", location);
    }
  } catch {
    status.textContent = c.unavailable;
  }
}
