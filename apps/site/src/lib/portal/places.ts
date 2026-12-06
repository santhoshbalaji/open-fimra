import { outlookEnabled } from "../fire-map/config";
import { formatCount, formatMeasurement } from "../numbers";
import { pageHref } from "../pages";
import { stateNames } from "../place-search";
import { snapshotLabel } from "../timestamps";
import { pagePublication } from "../fire-map/publication";
import { areaPath, collect, pageAreas, periods, placeHref, preparePlaceLinks, words,
  type Areas, type NationalSeason, type Period, type Place, type Summary } from "./areas";
import { dailySeries, dateLabel, istDate, kpi, matchedDays, months, orderedSeasons,
  seasonCurve, seasonLabel, unavailable } from "./charts";
import { element, graphic, link, table, tableFallback } from "./dom";

const metric = (n: number | null) => n == null ? unavailable : formatMeasurement(n);

function setCutoff(board: HTMLElement, cutoff: string) {
  const time = board.querySelector<HTMLTimeElement>("[data-place-time]")!;
  time.dateTime = cutoff;
  time.textContent = snapshotLabel(time.dateTime);
  time.parentElement!.hidden = false;
}

function countCell(count: number | undefined, maximum: number) {
  if (count == null) return unavailable;
  const cell = element("span", "", "directory-count");
  const bar = element("span", "", "mini-bar");
  bar.style.setProperty("--bar-fill", `${count / maximum * 100}%`);
  bar.setAttribute("aria-hidden", "true");
  cell.append(formatCount(count), bar);
  return cell;
}

interface StateDirectory {
  schema_version: number;
  as_of: string;
  periods: Period[];
  rows: [Place, number, number, number][];
}

function stateDirectory(content: HTMLElement, records: { place: Place; counts: (number | undefined)[] }[]) {
  const max = periods.map((_, i) => Math.max(1, ...records.map(record => record.counts[i] ?? 0)));
  const labels = ["State or union territory", ...periods.map(([, label]) => label)];
  const headers = labels.map(label => {
    const button = element("button", label, "directory-sort");
    button.type = "button";
    button.setAttribute("aria-label", label);
    return button;
  });
  const view = table("Tree-cover hotspot counts by state or union territory", headers, records.map(record => [
    link(record.place.name, placeHref(record.place)),
    ...record.counts.map((count, i) => countCell(count, max[i])),
  ]), [1, 2, 3]);
  const body = view.querySelector("tbody")!;
  const rows = records.map((record, i) => ({ ...record, row: body.rows[i] }));
  let active = -1;
  let ascending = false;
  function sort(column: number) {
    ascending = column === active ? !ascending : column === 0;
    active = column;
    headers.forEach((button, i) => {
      button.parentElement!.removeAttribute("aria-sort");
      if (i === column) button.parentElement!.setAttribute("aria-sort", ascending ? "ascending" : "descending");
    });
    rows.sort((a, b) => {
      const names = a.place.name.localeCompare(b.place.name, "en-IN");
      if (column === 0) return ascending ? names : -names;
      const one = a.counts[column - 1];
      const two = b.counts[column - 1];
      if (one == null || two == null) return Number(one == null) - Number(two == null) || names;
      return (ascending ? one - two : two - one) || names;
    });
    for (const { row } of rows) body.append(row);
  }
  headers.forEach((button, column) => button.addEventListener("click", () => sort(column)));
  sort(2);
  const card = element("section", "", "surface-card");
  card.append(view, element("p", "Totals are counts of detections. They are affected by the size of each area, tree cover and satellite coverage.", "chart-note"));
  if (records.some(record => record.counts.some(count => count === undefined))) {
    card.append(element("p", "Some state counts are unavailable.", "chart-note"));
  }
  content.append(card);
}

async function districtRank(areas: Areas, state: Place, summary: Summary) {
  const districts = new Map((await areas.districts(state)).map(place => [place.lgd_code, place]));
  const card = element("section", "", "surface-card");
  card.append(element("h2", "Leading districts", "chart-title"));
  const controls = element("div", "", "portal-controls");
  const label = element("label", "Rank by");
  const select = element("select");
  for (const [key, text] of periods) {
    const option = element("option", text);
    option.value = key;
    select.append(option);
  }
  select.value = "last_7d";
  label.append(select);
  controls.append(label);
  const results = element("div");
  function show() {
    const key = select.value as Period;
    const ranks = summary.top_areas?.[key] ?? [];
    const rows = ranks.flatMap(([code, count]) => {
      const district = districts.get(code);
      if (!district) return [];
      return [[link(district.name, placeHref(district)), code, countCell(count, ranks[0][1])]];
    });
    results.replaceChildren(rows.length ? table("District rankings", ["District", "LGD", "Tree-cover hotspots"], rows, [2])
      : element("p", "No districts recorded tree-cover hotspots in this period.", "chart-note"));
  }
  select.addEventListener("change", show);
  show();
  card.append(controls, results);
  return card;
}

function seasonCalendar(summary: Summary, areas: Areas, current: NationalSeason) {
  const figure = element("figure", "", "surface-card");
  const days = dailySeries(summary, areas);
  const gapDays = new Set<string>();
  for (const gap of current.coverage.known_source_gaps) {
    const start = istDate(Date.parse(gap.from ?? gap.since ?? ""));
    const end = gap.to ? istDate(Date.parse(gap.to) - 1) : days.at(-1)?.[0] ?? start;
    for (const [day] of days) if (start <= day && day <= end) gapDays.add(day);
  }
  const monthGrid = element("div", "", "calendar-months");
  const labels = new Intl.DateTimeFormat("en-IN", { month: "short", timeZone: "UTC" });
  const list = new Map<string, HTMLDivElement>();
  for (const [date, count] of days) {
    const month = date.slice(0, 7);
    if (!list.has(month)) {
      const wrapper = element("div", "", "calendar-month");
      const grid = element("div", "", "calendar-days");
      wrapper.append(element("span", labels.format(new Date(date)), "chart-note"), grid);
      monthGrid.append(wrapper);
      list.set(month, grid);
      const weekday = (new Date(date).getUTCDay() + 6) % 7;
      for (let i = 0; i < weekday; i++) grid.append(element("span"));
    }
    const day = element("span", "", "calendar-day");
    day.dataset.level = String(count >= 20 ? 4 : count >= 8 ? 3 : count >= 3 ? 2 : count > 0 ? 1 : 0);
    if (gapDays.has(date)) day.dataset.gap = "";
    day.title = `${dateLabel(date)} · ${formatCount(count)} hotspots${gapDays.has(date) ? " · known source gap" : ""}`;
    list.get(month)!.append(day);
  }
  monthGrid.setAttribute("aria-hidden", "true");
  const key = element("div", "", "chart-key");
  ["0", "1–2", "3–7", "8–19", "20+"].forEach((label, i) => {
    const item = element("span");
    const swatch = element("i", "", "calendar-day");
    swatch.dataset.level = String(i);
    swatch.setAttribute("aria-hidden", "true");
    item.append(swatch, label);
    key.append(item);
  });
  const gap = element("span");
  const swatch = element("i", "", "calendar-day");
  swatch.dataset.gap = "";
  swatch.setAttribute("aria-hidden", "true");
  gap.append(swatch, "Known source gap");
  key.append(gap);
  figure.append(element("figcaption", "Daily activity calendar", "chart-title"),
    element("p", `${seasonLabel(current.start_year)} · Each square is one IST day. Weeks start on Monday. Cloud coverage is unknown.`, "chart-note"),
    monthGrid, key);
  figure.append(tableFallback("Daily tree-cover hotspots", ["IST date", "Hotspots", "Coverage note"],
    days.map(([date, count]) => [dateLabel(date), formatCount(count), [
      gapDays.has(date) ? "Known source gap" : "", date === current.coverage.in_progress_day ? "Day in progress" : "",
    ].filter(Boolean).join(" · ") || unavailable])));
  return figure;
}

function powerPanels(summary: Summary) {
  const figure = element("figure", "", "surface-card");
  figure.append(element("figcaption", "Fire radiative power by sensor family", "chart-title"),
    element("p", "Measured ranges for tree-cover hotspots this season, in megawatts (MW). Panels share a scale.", "chart-note"));
  const groups = Object.entries(summary.periods.season_to_date.frp_by_sensor_family);
  const labels: Record<string, string> = { viirs: "VIIRS", modis: "MODIS", slstr: "Sentinel-3 SLSTR", seviri: "Meteosat SEVIRI" };
  const maximum = Math.max(1, ...groups.map(([, power]) => power.max_mw ?? 0));
  const grid = element("div", "", "power-panels");
  const rows = groups.map(([family, power]) => {
    const label = labels[family] ?? family.toUpperCase();
    const panel = element("div", "", "power-panel");
    panel.append(element("p", label, "chart-title"));
    const { min_mw: low, max_mw: high } = power;
    if (low != null && high != null) {
      const chart = graphic("svg", { viewBox: "0 0 240 24", "aria-hidden": "true" });
      const x = (mw: number) => 8 + mw / maximum * 224;
      chart.append(graphic("line", { x1: 8, x2: 232, y1: 12, y2: 12, class: "chart-gridline" }),
        graphic("line", { x1: x(low), x2: x(high), y1: 12, y2: 12, class: "power-range" }));
      for (const value of new Set([low, high])) chart.append(graphic("circle", { cx: x(value), cy: 12, r: 3.5, class: "power-dot" }));
      panel.append(chart, element("p", `${metric(low)}–${metric(high)} MW`, "numeric"));
    } else {
      panel.append(element("p", "No FRP measurements.", "chart-note"));
    }
    panel.append(element("p", `${formatCount(power.with_frp)} of ${formatCount(power.observations)} measured`, "chart-note"));
    grid.append(panel);
    return [label, formatCount(power.observations), formatCount(power.with_frp), metric(low), metric(high)];
  });
  if (groups.length) figure.append(grid, tableFallback("Season fire radiative power by family",
    ["Sensor family", "Hotspots", "With FRP", "Min MW", "Max MW"], rows));
  else figure.append(element("p", "No sensor families reported tree-cover hotspots this season.", "chart-note"));
  return figure;
}

function additionalCounts(summary: Summary) {
  const detail = element("section", "", "surface-card");
  detail.append(element("h2", "Observed fire days and all-land counts", "chart-title"),
    element("p", "An observed fire day is an IST date with at least one tree-cover hotspot. All-land counts include unclassified observations and other land cover.", "chart-note"),
    table("Activity by period", ["Period", "Observed fire days", "All-land detections"], periods.map(([key, label]) => [
      label, formatCount(summary.periods[key].observed_fire_days), formatCount(summary.periods[key].all_land_detections),
    ])));
  return detail;
}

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
  const district = place !== state;
  board.querySelector("[data-place-heading]")!.textContent = place.name;
  board.querySelector("[data-place-lede]")!.textContent = "Satellite observations of possible fires in tree cover.";
  document.title = `${place.name} | Open FIMRA`;
  const code = board.querySelector<HTMLElement>("[data-place-code]")!;
  code.textContent = `LGD ${district ? "district" : "state / union territory"} ${place.lgd_code}`;
  code.hidden = false;
  const crumbs = board.querySelector<HTMLElement>("[data-place-crumbs]")!;
  const current = element("span", place.name);
  current.setAttribute("aria-current", "page");
  const items = [link("Places", pageHref("places")), ...(district ? [link(state.name, placeHref(state))] : []), current];
  const list = crumbs.querySelector("ol")!;
  list.replaceChildren(...items.map(item => {
    const entry = element("li");
    entry.append(item);
    return entry;
  }));
  crumbs.hidden = false;
}

export async function placeBoard(board: HTMLElement, endpoint: string) {
  const status = board.querySelector("[data-place-status]")!;
  const content = board.querySelector<HTMLElement>("[data-place-content]")!;
  const query = new URLSearchParams(location.search);
  const path = board.dataset.placePath || query.get("place");
  const legacy = query.get("state");
  const fallbackName = !path && stateNames.find(name => name === legacy);
  if (fallbackName) board.querySelector("[data-place-heading]")!.textContent = fallbackName;
  if (!endpoint) return;
  status.textContent = "Reading published place data…";
  const links = preparePlaceLinks();
  try {
    if (!path && !legacy) {
      const version = await pagePublication(endpoint);
      const directory = await version.stateDirectory<StateDirectory>();
      if (directory) {
        if (directory.schema_version !== 1 || directory.as_of !== version.snapshot.map_as_of ||
            directory.periods.join(",") !== periods.map(([key]) => key).join(",")) {
          throw new Error("Unsupported state directory");
        }
        await links;
        setCutoff(board, directory.as_of);
        stateDirectory(content, directory.rows.map(([place, ...counts]) => ({ place, counts })));
      } else {
        const areas = await pageAreas(endpoint);
        const records = await collect(areas.index.states, async place => {
          const details = await areas.summary(place).catch(() => null);
          return { place, counts: periods.map(([key]) => details?.periods[key].map_detections) };
        });
        await links;
        setCutoff(board, areas.index.as_of);
        stateDirectory(content, records);
      }
    } else {
      const areas = await pageAreas(endpoint);
      await links;
      setCutoff(board, areas.index.as_of);
      const found = await findPlace(areas, path, legacy);
      if (!found) {
        status.textContent = "This place is missing from the published directory.";
        content.append(link("Browse places", pageHref("places")));
        return;
      }
      const { place, state } = found;
      showPlaceHeader(board, place, state);
      const outlook = outlookEnabled ? board.querySelector<HTMLElement>("[data-regional-outlook]") : null;
      if (outlook) void import("./outlook-summary").then(({ showRegionalOutlook }) => showRegionalOutlook(outlook, areas, place));
      const summary = await areas.summary(place);
      const kpis = element("div", "", "kpi-grid");
      kpis.append(...periods.map(([key, label]) => kpi(label + " · Tree-cover hotspots", summary.periods[key].map_detections)),
        kpi("Observed fire days · Season", summary.periods.season_to_date.observed_fire_days));
      const seasonal = element("div", "", "portal-columns");
      const activity = element("div", "", "portal-stack");
      content.append(kpis, seasonal, activity, powerPanels(summary), additionalCounts(summary));
      const credits = element("p", "Place names and codes from the Local Government Directory (LGD). Survey of India boundaries are used for lookup on the data host.", "chart-note");
      content.append(credits);
      const results = await Promise.allSettled([
        areas.seasons().then(async seasons => {
          const published = orderedSeasons(seasons);
          const series = await Promise.all(published.map(async national => ({ national, bins: await areas.areaSeason(place, national) })));
          seasonal.append(seasonCurve(series, areas, true), seasonCalendar(summary, areas, published[0]),
            matchedDays(published[0], series[0].bins));
        }),
        ...(place === state ? [districtRank(areas, state, summary).then(node => activity.append(node))] : []),
      ]);
      if (results[0].status === "rejected") seasonal.append(element("p", "Season details are unavailable.", "chart-note"));
      if (results[1]?.status === "rejected") activity.append(element("p", "District rankings are unavailable.", "chart-note"));
    }
    status.textContent = "";
  } catch {
    status.textContent = "Published place data is unavailable.";
  }
}

export async function nationalSeasons(board: HTMLElement, endpoint: string) {
  const status = board.querySelector("[data-season-status]")!;
  status.textContent = "Reading published season data…";
  try {
    const areas = await pageAreas(endpoint);
    const seasons = orderedSeasons(await areas.seasons());
    const content = board.querySelector("[data-season-content]")!;
    const column = areas.column("viirs_map_detections");
    const monthly = element("section", "", "surface-card");
    monthly.append(element("h2", "Monthly VIIRS hotspot counts", "chart-title"),
      table("VIIRS tree-cover hotspots by IST month", ["Month", ...seasons.map(season => seasonLabel(season.start_year))],
        months.map((month, i) => [month, ...seasons.map(season => {
          const [date, counts] = season.monthly[i];
          if (!counts) return unavailable;
          const partial = [season.coverage.archive_start_utc, season.coverage.in_progress_day].some(day => day?.startsWith(date));
          return formatCount(counts[column]) + (partial ? " · partial" : "");
        })])));
    const coverage = element("section", "", "surface-card");
    const reasons: Record<string, string> = {
      archive_starts_during_season: "Archive began during the season", season_in_progress: "Season in progress",
      known_source_gaps: "Known source gaps",
    };
    coverage.append(element("h2", "Season coverage", "chart-title"),
      table("Archive coverage by season", ["Season", "Coverage status"], seasons.map(({ start_year, coverage }) => [
        seasonLabel(start_year), coverage.partial
          ? "◐ Partial · " + coverage.partial_reasons.map(reason => reasons[reason] ?? "Coverage gap").join(" · ")
          : "Full season in archive",
      ])), element("p", "Satellite coverage varies by place and date. A zero count can occur on a day with unknown coverage.", "chart-note"));
    content.append(seasonCurve(seasons.map(national => ({ national, bins: national })), areas),
      monthly, coverage, matchedDays(seasons[0], seasons[0]));
    setCutoff(board, areas.index.as_of);
    status.textContent = "";
  } catch {
    status.textContent = "Published season data is unavailable.";
  }
}
