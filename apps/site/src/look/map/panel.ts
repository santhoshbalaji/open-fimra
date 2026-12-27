import { feedLabels } from "../../lib/fire-map/feed-status";
import { hour, publicSources, type FireGroup, type HotspotFeature, type OfficialAlert } from "../../lib/fire-map/publication";
import { sourceLabels } from "../../lib/map-symbols";
import { formatCount } from "../../lib/numbers";
import { firePageHref } from "../../lib/pages";
import { displayPlace, type Areas, type Place, type Summary } from "../../lib/portal/areas";
import { dailySeries, istDate, plusDays } from "../../lib/portal/charts";
import { element, link } from "../../lib/portal/dom";
import { feedAges } from "../../lib/portal/methods";
import { dayAndTime, timeLabel } from "../../lib/timestamps";
import { dayNumbers, drawDays, fillRows } from "../draw";
import { agency, alertsFor, inForce } from "../official";
import { passStarts } from "../passes-time";
import type { Time } from "../times";
import { satelliteName } from "./day";
import type { Labels } from "./view";

export type Part = <T extends HTMLElement = HTMLElement>(name: string) => T;
export const validCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const shortDate = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const day = (date: string) => shortDate.format(new Date(date));

/** The map assigns a group the time and place of its latest point. A tracked
 * record can span groups and districts. Keep both fields from the same group. */
export function possibleFires(groups: readonly FireGroup[]) {
  const large = new Map<string, FireGroup>();
  const others = [];
  for (const group of groups) {
    if (group.steady) continue;
    if (!group.large || !group.event) { others.push(group); continue; }
    const prior = large.get(group.event);
    if (!prior || Date.parse(group.last) > Date.parse(prior.last)) large.set(group.event, group);
  }
  return [...large.values(), ...others];
}

export function details(part: Part, choose: (item: OfficialAlert) => void) {
  const dialog = part<HTMLDialogElement>("details");
  part("close").onclick = () => dialog.close();
  function open(title: string, body: string) {
    for (const name of ["info-details", "alert-list", "large-list"]) part(name).hidden = name !== body;
    dialog.querySelector("h2")!.textContent = title;
    dialog.showModal();
    dialog.scrollTop = 0;
  }

  function info(areas: Areas) {
    part("as-of").textContent = timeLabel(areas.index.as_of);
    part("feeds").replaceChildren();
    part("feed-delay").hidden = true;
    part("info").onclick = part("coverage").onclick = async () => {
      const list = element("div", "Loading checks…");
      part("feeds").replaceChildren(list);
      part("steady-help").hidden = !part("steady-line").hidden;
      open("Satellite data", "info-details");
      try {
        const { feeds } = feedAges(await areas.version.freshness());
        if (!list.isConnected) return;
        const delayed = feeds.filter(feed => feed.state === "delayed");
        const warning = part("feed-delay");
        warning.hidden = !delayed.length;
        warning.textContent = `Delayed satellite data from ${delayed.map(feed => sourceLabels[publicSources[feed.source]]).join(", ")}.`;
        list.replaceChildren(...feeds.map(({ source, poll, state }) => {
          const row = element("div", "", "between");
          row.append(element("span", sourceLabels[publicSources[source]]),
            element("small", [state !== "current" && feedLabels[state], poll && timeLabel(poll)].filter(Boolean).join(" · ")));
          return row;
        }));
      } catch { list.textContent = "Feed checks are unavailable."; }
    };
  }

  function official(alerts: OfficialAlert[] | undefined, place?: Place) {
    const items = place ? alertsFor(alerts ?? [], place) : alerts?.filter(inForce) ?? [];
    const button = part("official-line");
    part("official-missing").hidden = alerts !== undefined;
    button.hidden = !items.length;
    if (!items.length) return;
    button.querySelector("span")!.textContent = items.length === 1 ? "Official pre-fire alert" : "Official pre-fire alerts";
    button.querySelector("b")!.textContent = formatCount(items.length);
    button.onclick = () => {
      const active = items.filter(inForce);
      if (!active.length) { button.hidden = true; return; }
      fillRows(part("alert-list").querySelector("ul")!, active.map(item => ({
        label: item.area, note: `${agency(item)} · Until ${timeLabel(item.expires)}`,
        choose: () => { dialog.close(); if (inForce(item)) choose(item); },
      })));
      open("Official pre-fire alerts", "alert-list");
    };
  }

  function large(fires: FireGroup[] | undefined, enabled: boolean) {
    const button = part("large-line");
    const rows = fires?.filter(item => item.large).sort((a, b) => b.hotspots - a.hotspots || Date.parse(b.last) - Date.parse(a.last));
    const incomplete = !rows || rows.some(item => !item.event);
    part("large-link").hidden = !enabled || !incomplete;
    button.hidden = !enabled || incomplete || !rows?.length;
    if (!rows || button.hidden) return;
    const title = rows.length === 1 ? "Large possible fire" : "Large possible fires";
    button.querySelector("span")!.textContent = title;
    button.querySelector("b")!.textContent = formatCount(rows.length);
    button.onclick = () => {
      part("large-list").querySelector("ul")!.replaceChildren(...rows.map(item => {
        const li = element("li");
        const anchor = link("", firePageHref(item.event!));
        const name = element("span", displayPlace(item.state || "India"));
        name.append(element("small", `Last seen ${timeLabel(item.last)}`));
        anchor.append(name, element("b", formatCount(item.hotspots)));
        li.append(anchor);
        return li;
      }));
      open(title, "large-list");
    };
  }
  return { info, official, large, close: () => dialog.close() };
}

export function lastSeen(part: Part, time: Time, when?: string) {
  const line = part("last"), latest = part("latest");
  latest.hidden = true;
  line.textContent = time.key === "season" ? "Since 1 Nov" : "Data coverage";
  if (!when || !Number.isFinite(Date.parse(when))) return;
  const [date, clock] = dayAndTime(when);
  // The title says IST and the details give the full date. This leaves room for the other count.
  line.textContent = `Last seen ${time.key === "7d" ? `${date.replace(/ \d{4}$/, "")}, ${clock}` : `${clock} IST`}`;
  latest.hidden = false;
  latest.textContent = `Last seen ${timeLabel(when)}`;
}

/** Group by minute AND satellite, including the day when the window crosses midnight. */
export function observations(part: Part, points: HotspotFeature[], complete: boolean) {
  const content = part("observation-times"), more = part("all-times");
  // The hotspots of one satellite pass share one row, with the first time of the pass.
  const looks = points.map(({ properties: { satellite, observed_at } }) => ({
    satellite: satelliteName(satellite || "Satellite not reported"), date: observed_at,
  }));
  const starts = passStarts(looks);
  const bins = Map.groupBy(points.map((_, i) => i), i => {
    const [date, clock] = dayAndTime(starts[i]);
    return `${date}|${clock} · ${looks[i].satellite}`;
  });
  const rows = [...bins];
  function show(all: boolean) {
    content.replaceChildren();
    if (!complete && rows.length) content.append(element("p", "Only some observation times are available.", "hint"));
    let previous = "";
    const list = element("dl");
    for (const [key, group] of all ? rows : rows.slice(0, 3)) {
      const [date, label] = key.split("|");
      const row = element("div"), name = element("dt");
      if (previous !== date) name.append(element("small", date + " · Times in IST"));
      previous = date;
      name.append(label);
      row.append(name, element("dd", formatCount(group.length)));
      list.append(row);
    }
    content.append(list);
    more.hidden = rows.length <= 3;
    more.textContent = all ? "Show fewer times" : "See all observation times";
    more.setAttribute("aria-expanded", String(all));
    more.onclick = () => show(!all);
  }
  show(false);
}

/** The names of the districts hold their centres. A second try asks for the names again too. */
export async function weather(part: Part, areas: Areas, place: Place, names: (again: boolean) => Promise<Labels>, current: () => boolean, again = false) {
  const heading = part("forecast-day"), body = part("forecast-short");
  let failed = false;
  heading.textContent = "";
  body.replaceChildren(element("p", "Loading forecast…", "hint"));
  try {
    const centre = (await names(again)).districts.find(([code]) => String(code) === place.lgd_code);
    if (!current()) return;
    const result = centre && await areas.version.forecastAt(centre[2], centre[3]);
    if (!current()) return;
    const now = Date.now(), today = istDate(now);
    const next = result?.days.find(entry => entry.date === plusDays(today, 1)) ?? result?.days.find(entry => entry.date === today);
    // Same 36-hour limit as the publisher, including a snapshot left open overnight.
    const age = result ? now - Date.parse(result.cycle_at) : NaN;
    if (result && next && age >= 0 && age <= 36 * hour && Number.isFinite(next.temperature_max_c) && Number.isFinite(next.wind_max_km_h)) {
      heading.textContent = " · " + day(next.date);
      const line = element("p", "High ");
      line.append(element("b", `${next.temperature_max_c} °C`), " · Wind up to ", element("b", `${next.wind_max_km_h} km/h`));
      body.replaceChildren(line, element("small", "NOAA GFS model · Run " + timeLabel(result.cycle_at)));
      return;
    }
  } catch { failed = true; }
  if (!current()) return;
  body.replaceChildren(element("p", failed ? "Couldn’t load the forecast." : "No current forecast is available.", "hint"));
  if (!failed) return;
  const button = element("button", "Try again", "more");
  button.type = "button";
  button.addEventListener("click", () => {
    const heading = part("weather").querySelector("h2")!;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    void weather(part, areas, place, names, current, true);
  });
  body.append(button);
}

export async function season(part: Part, areas: Areas, summary: Summary, time: Time, current: () => boolean, place?: Place) {
  const body = part("comparison");
  body.replaceChildren(element("p", "Loading comparison…", "hint"));
  part("daily").hidden = true;
  if (Array.isArray(summary.daily) && summary.daily.length) {
    const series = dailySeries(summary, areas);
    drawDays(part("days"), series)(time);
    dayNumbers(part("day-numbers"), series);
    part("daily").hidden = !series.length;
  }
  const national = await areas.season(String(areas.index.current_season));
  if (!current()) return;
  const { comparison } = place ? await areas.areaSeason(place, national) : national;
  if (!current()) return;
  const { matched_days: days, previous_start_year: previous, satellites, current_ranges: ranges } = national.coverage.comparison;
  const a = comparison?.viirs_map_detections, b = comparison?.previous_viirs_map_detections;
  if (!days || !previous || !validCount(a) || !validCount(b) || !ranges.length ||
    satellites.length !== 2 || !satellites.includes("NOAA-20") || !satellites.includes("NOAA-21")) {
    body.replaceChildren(element("p", "No matching complete days available.", "hint"));
    return;
  }
  const dates = ranges.map(([start, end]) => `${day(start)} to ${day(plusDays(end, -1))}`).join(", ");
  body.replaceChildren(element("p", `${dates} · ${days} complete ${days === 1 ? "day" : "days"}`, "sub"),
    element("p", "Only NOAA-20 and NOAA-21 hotspots in forest or tree cover.", "sub"));
  for (const [year, count] of [[national.start_year, a], [previous, b]]) {
    const line = element("div", "", "between"), bar = element("i");
    line.append(element("span", String(year)), element("b", formatCount(count)));
    bar.style.inlineSize = `${100 * count / Math.max(a, b, 1)}%`;
    body.append(line, bar);
  }
}
