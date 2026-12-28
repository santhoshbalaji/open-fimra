import { statusPill } from "../../components/ui/icons";
import { formatCount, formatMeasurement } from "../numbers";
import { pageHref } from "../pages";
import { words } from "../portal/areas";
import { element, link, table } from "../portal/dom";
import { dossierCopy as c } from "./copy";
import type { Credit, EventSummary, Meteosat, Range } from "./data";
import { when } from "./view";

const value = (number?: number | null) => number == null ? c.unavailableValue : formatMeasurement(number);
export const units = (number: number | null | undefined, unit: string) => number == null ? c.unavailableValue : `${value(number)} ${unit}`;
export const range = ([first, last]: Range, unit: string) =>
  first === last ? units(first, unit) : `${value(first)}–${value(last)} ${unit}`;
export const percent = (share: number) => share > 0 && share < .001 ? "<0.1%" : `${formatMeasurement(share * 100)}%`;
export const isHeat = (event: EventSummary) => event.tier === "persistent_stationary_heat";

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

/** The state page and the district page of a fire, where they are known. */
export function firePlaces(event: EventSummary) {
  const { state_name: state, district_name: district } = event;
  if (!state || !event.state_lgd_code) return [];
  const slug = (name: string, code: number, fallback: string) => `${words(name).join("-") || fallback}-${code}`;
  const place = (name: string, path: string) => ({ name, href: pageHref("places") + "?" + new URLSearchParams({ place: path }) });
  const path = slug(state, event.state_lgd_code, "state");
  return [place(state, path), ...(district && event.district_lgd_code
    ? [place(district, `${path}/${slug(district, event.district_lgd_code, "district")}`)] : [])];
}

export function creditNote(item: Credit) {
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

export function settingEvidence(event: EventSummary) {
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

export function progression(event: EventSummary) {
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

export function meteosat(series: Meteosat, credit?: Credit) {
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

export function history(event: EventSummary) {
  const panel = section(c.history, facts([[c.tracking, event.tracking_version]]));
  panel.id = "revision-history";
  const rows = event.dossier?.history?.map(row =>
    [formatCount(row.revision), c.revisions[row.reason] ?? c.unavailableValue, when(row.recorded_at)]);
  if (rows?.length) panel.append(table(c.history, [c.revision, c.reason, c.recorded], rows, [0], { visuallyHideCaption: true }));
  else panel.append(facts([[c.revision, formatCount(event.revision)],
    [c.reason, c.revisions[event.revision_reason] ?? c.unavailableValue]]));
  return panel;
}
