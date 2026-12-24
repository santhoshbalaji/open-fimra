import { briefsEnabled, recurrenceEnabled } from "../fire-map/config";
import { pagePublication, type PublishedVersion } from "../fire-map/publication";
import { pageHref } from "../pages";
import { areaPath, openAreas, placeHref, preparePlaceLinks, type Place } from "./areas";
import { openBriefs, periodKey, periodLabel, seasonLabel, type Brief, type BriefCounts, type OpenBriefs } from "./briefs";
import { element, link, table } from "./dom";

const base = pageHref("briefs");
const namedHref = (key: string) => base + key + "/";
const number = new Intl.NumberFormat("en-IN");
const date = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeZone: "UTC" });
const shortDate = (iso: string) => date.format(new Date(iso));
const lastDate = (exclusive: string) => date.format(new Date(Date.parse(exclusive) - 86_400_000));
const showCounts = (counts: number) => number.format(counts);
const delta = (change: number) => change > 0 ? "+" + showCounts(change) : showCounts(change);
const empty: BriefCounts = { detections: 0, observed_days: 0, comparable: [0, 0], references: {}, largest_events: [] };
const dossier = import.meta.env.PUBLIC_FIRE_DOSSIER === "1";
const priorityEnabled = briefsEnabled && recurrenceEnabled;

function section(heading: string, ...children: HTMLElement[]) {
  const view = element("section");
  view.append(element("h2", heading), ...children);
  return view;
}

function list(links: HTMLElement[], weeks = false) {
  const items = element("ul", "", weeks ? "brief-links brief-week-links" : "brief-links");
  for (const entry of links) {
    const item = element("li");
    item.append(entry);
    items.append(item);
  }
  return items;
}

function areaHref(place: Place, key: string) {
  const href = placeHref(place);
  const path = areaPath(place);
  return href.endsWith(`/${path}/`)
    ? namedHref("places/" + path) + "?" + new URLSearchParams({ period: key })
    : namedHref("current") + "?" + new URLSearchParams({ period: key, place: path ?? "" });
}

function periodIndex(content: HTMLElement, briefs: OpenBriefs) {
  const { index, periods, href } = briefs;
  content.append(
    section("Fire seasons", list(periods.filter(key => key.startsWith("season-")).map(key =>
      link(periodLabel(key), namedHref(key))))),
    section("Completed weeks", list(periods.filter(key => key.includes("-W") && key !== index.current_week).map(key =>
      link(key, namedHref(key))), true)),
  );
  if (priorityEnabled && index.repeated_detections) {
    content.prepend(link("Areas with repeated fire detections in past seasons", namedHref("repeated-detections")));
  }
  content.append(link("Briefs index JSON", href));
}

function previousWeek(brief: Brief, counts: BriefCounts) {
  const previous = brief.references.find(reference => reference.season === null);
  if (!previous) return section("Change from the previous ISO week",
    element("p", "A previous-week comparison needs completed days in both weeks within the detection archive."));
  const [current, currentDays] = counts.completed ?? [0, 0];
  const [detections, days] = counts.references[previous.period] ?? [0, 0];
  return section("Change from the previous ISO week",
    element("p", `These figures use recorded detections on the same completed weekdays. Archive receipts for both comparison satellites cover ${previous.covered_days} of ${brief.completed_days} matched days in the previous week. Satellite coverage can differ between weeks.`),
    table("Matched weekdays", ["Period", "Dates (IST)", "Detections", "Observed fire days"], [
      ["This week", `${shortDate(brief.start)} to ${lastDate(brief.completed_end_exclusive)}`, showCounts(current), showCounts(currentDays)],
      ["Previous ISO week", `${shortDate(previous.start)} to ${lastDate(previous.end_exclusive)}`, showCounts(detections), showCounts(days)],
      ["Change", "", delta(current - detections), delta(currentDays - days)],
    ]));
}

function comparison(brief: Brief, counts: BriefCounts) {
  const references = brief.references.filter(reference => reference.season !== null);
  const earlier = references.map(reference => seasonLabel(reference.season!));
  const coverage = element("p", earlier.length
    ? `Earlier fire seasons in this comparison are ${earlier.join(", ")}.`
    : "No earlier fire seasons meet the archive coverage rule for this period.");
  const result = section("Earlier season comparisons", coverage);
  if (references.length) {
    const [current, currentDays] = counts.comparable;
    result.append(table("Change in NOAA-20 and NOAA-21 detections and observed fire days", [
      "Comparison period", "Matched dates (IST)", "Detections", "Detection change", "Observed fire days", "Fire day change",
    ], [
      ["This period", `${shortDate(brief.start)} to ${lastDate(brief.completed_end_exclusive)}`,
        showCounts(current), "—", showCounts(currentDays), "—"],
      ...references.map(({ period, start, end_exclusive }) => {
        const [detections, days] = counts.references[period] ?? [0, 0];
        return [periodLabel(period),
          `${shortDate(start)} to ${lastDate(end_exclusive)}`,
          showCounts(detections), delta(current - detections), showCounts(days), delta(currentDays - days)];
      }),
    ]));
  }
  return result;
}

function events(brief: Brief, counts: BriefCounts) {
  const view = section("Largest published fires");
  if (!brief.events_published) view.append(element("p", "Fire event pages were unavailable for this publication."));
  else if (!counts.largest_events.length) view.append(element("p", "No published large-tier fires were last observed in this period."));
  else {
    const items = element("ol");
    for (const event of counts.largest_events) {
      const row = element("li");
      if (dossier && /^IN-\d{4}-[A-Z2-7]{26}$/.test(event.id)) {
        row.append(link(event.id, pageHref("dossier") + "?" + new URLSearchParams({ id: event.id })));
      } else row.append(event.id);
      row.append(` · ${showCounts(event.tree_cover_count)} lifetime detections in forest or tree cover · Last observed ${shortDate(event.last_observed_day)}`);
      items.append(row);
    }
    view.append(items);
  }
  return view;
}

async function areaViews(version: PublishedVersion, path: string | undefined) {
  if (!version.snapshot.areas) return { places: [] as Place[], state: undefined, district: undefined };
  const [areas] = await Promise.all([openAreas(version), preparePlaceLinks()]);
  if (!path) return { places: areas.index.states, state: undefined, district: undefined };
  const [statePath, districtPath] = path.split("/");
  const state = areas.index.states.find(place => areaPath(place) === statePath);
  if (!state) throw new Error("Unknown brief area");
  const places = await areas.districts(state);
  const district = districtPath ? places.find(place => areaPath(place) === path) : undefined;
  if (districtPath && !district) throw new Error("Unknown brief district");
  return { places, state, district };
}

function choosePeriod(path: string, key: string, briefs: OpenBriefs) {
  const form = element("form", "", "brief-controls");
  form.method = "get";
  const label = element("label", "Period ");
  const select = element("select");
  select.name = "period";
  for (const id of briefs.periods) {
    const option = element("option", id === briefs.index.current_week ? "This week so far" : periodLabel(id));
    option.value = id;
    option.selected = id === key;
    select.append(option);
  }
  if (!location.pathname.includes("/places/")) {
    const field = element("input");
    field.type = "hidden";
    field.name = "place";
    field.value = path;
    form.append(field);
  }
  label.append(select);
  form.append(label, element("button", "View brief"));
  return form;
}

async function showPeriod(content: HTMLElement, heading: HTMLElement, version: PublishedVersion,
                          briefs: OpenBriefs, key: string, path: string | undefined) {
  const file = briefs.period(key);
  if (!file) return false;
  const brief = await file.read();
  let counts = brief.india;
  let href = file.href;
  const { places, state, district } = await areaViews(version, path).catch(error => {
    if (path) throw error;
    return { places: [], state: undefined, district: undefined };
  });
  if (state) {
    const regional = briefs.area(key, brief, state.lgd_code);
    if (regional) {
      const rows = (await regional.read()).areas;
      counts = rows[district ? `district/${district.lgd_code}` : `state/${state.lgd_code}`] ?? empty;
      href = regional.href;
    } else counts = empty;
  }
  const region = district ?? state;
  const country = region ? `${region.name} (LGD ${region.lgd_code})` : "India";
  const label = key === briefs.index.current_week ? "This week so far"
    : key.startsWith("season-") ? `${periodLabel(key)} · ${brief.in_progress ? "Season to date" : "End of season"}`
    : periodLabel(key);
  heading.textContent = `${country} · ${label}`;
  const dates = element("p", `${shortDate(brief.start)} to ${lastDate(brief.end_exclusive)} (IST)`, "brief-date");
  const totals = element("dl", "", "brief-counts");
  for (const [name, count] of [["Detections in forest or tree cover", counts.detections], ["Observed fire days", counts.observed_days]] as const) {
    const item = element("div");
    item.append(element("dt", name), element("dd", showCounts(count)));
    totals.append(item);
  }
  const { index } = briefs;
  const coverage = section("Archive coverage",
    element("p", `The published detection archive starts ${shortDate(index.archive_start_utc)} (UTC). Archive receipts cover ${brief.covered_days} of ${brief.completed_days} completed days for both ${index.comparison_satellites.join(" and ")}.`),
    element("p", "The counts use the available observations. Cloud, gaps between passes and missing archive windows can leave fires unseen."),
  );
  if (brief.in_progress) coverage.append(element("p", `The totals may include detections from the in-progress IST day, ${shortDate(brief.completed_end_exclusive)}. Comparisons use completed days only.`));
  content.append(dates, totals, coverage);
  if (key.includes("-W")) content.append(previousWeek(brief, counts));
  content.append(comparison(brief, counts), events(brief, counts));
  if (region && path) {
    content.append(choosePeriod(path, key, briefs));
    const navigation = element("nav", "", "brief-controls");
    navigation.setAttribute("aria-label", "Broader area");
    navigation.append(link("India", namedHref(key)));
    if (district && state) navigation.append(link(state.name, areaHref(state, key)));
    content.append(navigation);
  }
  if (!district && places.length) {
    const navigation = section(state ? "District briefs" : "State and territory briefs", list(places.map(place =>
      link(place.name, areaHref(place, key)))));
    navigation.classList.add("brief-navigation");
    content.append(navigation);
  }
  const source = element("p", "Open FIMRA Fire Map · ");
  source.append(link("Brief JSON", href), document.createTextNode(" · "), link("Methods", pageHref("methods") + "#fire-briefs"));
  content.append(source);
  return true;
}

async function priorityView(content: HTMLElement, briefs: OpenBriefs) {
  const file = priorityEnabled ? briefs.priority() : null;
  if (!file) return false;
  const priority = await file.read();
  if (priority.schema_version !== 1) return false;
  const seasons = priority.seasons_used.map(seasonLabel);
  content.append(element("p", seasons.length
    ? `The ranking uses ${seasons.length} completed seasons (${seasons.join(", ")}).`
    : "The ranking uses 0 seasons. No completed fire seasons meet the archive coverage rule."));
  content.append(element("p", "The rankings describe repeated satellite detections in the available archive."));
  content.append(element("p", `Eligible detections have at least ${priority.tree_cover_share_min_percent}% tree cover in the pixel, or lie on recorded forest. Places that are hot all year are left out.`));
  if (seasons.length < priority.minimum_seasons) {
    content.append(element("p", `At least ${priority.minimum_seasons} fully covered, completed seasons are needed to list areas.`));
  } else {
    if (priority.districts.length) content.append(table("Districts with repeated detections", [
      "District", "State or territory", "District LGD code", "State LGD code", "Seasons with detections",
    ], priority.districts.map(row => [row.name, row.state_name, row.lgd_code, row.state_lgd_code, showCounts(row.seasons_with_detections)])));
    else content.append(element("p", "No districts meet the repeated-detection rule."));
    const map = element("p");
    map.append(link("View repeated detections in the 5 km recurrence grid", pageHref("map") + "?recurrence=1&metric=repeated_seasons"));
    content.append(map);
  }
  content.append(link("Ranking JSON", file.href), document.createTextNode(" · "),
    link("Ranking method", pageHref("methods") + "#repeated-detections"));
  return true;
}

export async function showBrief(root: HTMLElement) {
  const status = root.querySelector<HTMLElement>("[data-brief-status]")!;
  const content = root.querySelector<HTMLElement>("[data-brief-content]")!;
  const mode = root.dataset.briefs;
  const parameters = new URLSearchParams(location.search);
  const path = root.dataset.place || (mode === "current" ? parameters.get("place") ?? undefined : undefined);
  try {
    if (!root.dataset.publication) throw new Error("Brief publication is not configured");
    const version = await pagePublication(root.dataset.publication);
    const briefs = await openBriefs(version);
    if (!briefs) throw new Error("Briefs unavailable");
    if (mode === "index") periodIndex(content, briefs);
    else if (mode === "priority") {
      if (!await priorityView(content, briefs)) throw new Error("Priority data unavailable");
    } else {
      const requested = parameters.get("period") ?? "";
      const key = mode === "season" ? briefs.index.latest_season :
        (mode === "current" || mode === "area") && periodKey.test(requested) ? requested :
        mode && periodKey.test(mode) ? mode : briefs.index.current_week;
      if (!await showPeriod(content, root.querySelector("h1")!, version, briefs, key, path)) {
        throw new Error("Brief period unavailable");
      }
    }
    status.textContent = "";
  } catch {
    status.textContent = "Published data is unavailable for this brief.";
  }
}
