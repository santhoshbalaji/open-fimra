import { pagePublication, pointerUrl, type PublishedVersion } from "../fire-map/publication";
import { openMonths } from "../fire-map/months";
import { formatCount, formatMeasurement } from "../numbers";
import { pageHref } from "../pages";
import { openAreas, type Place } from "./areas";
import { dateLabel } from "./charts";
import { element, link, table } from "./dom";
import { publishCutoff } from "./panels";
import { archiveTimes } from "../timestamps";

const monthName = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const archiveLabels = {
  "points.csv": "Hotspots (CSV)",
  "points.geoparquet": "Hotspots (GeoParquet)",
  "aggregates.csv": "H3 counts (CSV)",
  "aggregates.parquet": "H3 counts (Parquet)",
  "README.txt": "Notice, licence and credits (TXT)",
};
type ArchiveFile = { label: string; href: string; bytes: number };
type ArchivePeriods = Map<string, ArchiveFile[]>;

function fileSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "Size unavailable";
  if (bytes < 1_000) return `${formatCount(bytes)} B`;
  if (bytes < 1_000_000) return `${formatMeasurement(bytes / 1_000)} KB`;
  return `${formatMeasurement(bytes / 1_000_000)} MB`;
}

function fileRow(label: string, href: string, size: string) {
  const row = element("li");
  const anchor = link(label, href);
  anchor.download = new URL(href).pathname.split("/").at(-1)!.replace(/^[a-f0-9]{64}-/, "");
  row.append(anchor, element("span", size, "reference-meta"));
  return row;
}

// Browsers ignore download on cross-origin links to inline files.
async function saveInlineFile(event: MouseEvent, panel: HTMLElement) {
  const anchor = (event.target as Element).closest<HTMLAnchorElement>("a[download]");
  if (!anchor || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
  const target = new URL(anchor.href);
  if (target.origin === location.origin || !/\.(geojson|json|csv|txt)$/.test(target.pathname)) return;
  if (anchor.dataset.openDirectly) return;
  event.preventDefault();
  if (anchor.getAttribute("aria-busy") === "true") return;
  const status = panel.querySelector("[data-save-state]")!;
  status.textContent = "Downloading " + anchor.textContent;
  anchor.setAttribute("aria-busy", "true");
  try {
    const response = await fetch(anchor.href, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error("Download unavailable");
    const url = URL.createObjectURL(await response.blob());
    const file = link("", url);
    file.download = anchor.download;
    file.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = "Download ready.";
  } catch {
    status.textContent = "Download unavailable. Select the link again to open the file directly.";
    anchor.dataset.openDirectly = "true";
  } finally {
    anchor.removeAttribute("aria-busy");
  }
}

async function measure(row: HTMLLIElement, href: string) {
  const size = row.querySelector("span")!;
  try {
    const response = await fetch(href, { signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error("File size unavailable");
    size.textContent = fileSize((await response.arrayBuffer()).byteLength);
  } catch {
    size.textContent = "Size unavailable";
  }
}

function loadCurrent(panel: HTMLElement, version: PublishedVersion) {
  const { points_24h, points_7d, map_budget } = version.snapshot;
  const files = panel.querySelector<HTMLUListElement>("[data-current-files]")!;
  const bytes = map_budget?.points_24h_gzip_bytes;
  const week = version.url(points_7d);
  const weekRow = fileRow("Last 7 days (FlatGeobuf)", week, "Checking size…");
  files.append(fileRow("Last 24 hours (GeoJSON)", version.url(points_24h),
    bytes > 0 ? fileSize(bytes) + " gzip" : "Size unavailable"), weekRow);
  files.hidden = false;
  panel.querySelector<HTMLElement>("[data-current-state]")!.hidden = true;
  const size = weekRow.querySelector("span")!;
  void version.weekSize().then(bytes => {
    size.textContent = bytes === undefined ? "" : fileSize(bytes);
  }).catch(() => { size.textContent = ""; });
}

async function archivePeriods(version: PublishedVersion) {
  const periods = { daily: new Map(), monthly: new Map() } as Record<"daily" | "monthly", ArchivePeriods>;
  const files = await version.downloadInventory();
  for (const [path, { bytes, sha256 }] of Object.entries(files)) {
    const entry = /^(daily|monthly)\/(\d{4}-\d{2}(?:-\d{2})?)\/([^/]+)$/.exec(path);
    if (!entry) continue;
    const [, kind, date, name] = entry;
    const label = archiveLabels[name as keyof typeof archiveLabels];
    if (!Object.hasOwn(archiveLabels, name)) continue;
    let href: string;
    try { href = version.download(path, sha256); } catch { continue; }
    const byDate = periods[kind as keyof typeof periods];
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date)!.push({ label, href, bytes });
  }
  return periods;
}

function enableArchive(panel: HTMLElement, version: PublishedVersion) {
  const button = panel.querySelector<HTMLButtonElement>("[data-browse]")!;
  const picker = panel.querySelector<HTMLElement>("#download-picker")!;
  const status = panel.querySelector("[data-archive-state]")!;
  const period = picker.querySelector<HTMLSelectElement>("#archive-period")!;
  const month = picker.querySelector<HTMLSelectElement>("#archive-month")!;
  const day = picker.querySelector<HTMLSelectElement>("#archive-day")!;
  const dayControl = picker.querySelector<HTMLElement>("[data-day-control]")!;
  const files = picker.querySelector("[data-archive-files]")!;
  const when = picker.querySelector("[data-archive-when]")!;
  const indian = picker.querySelector<HTMLElement>("[data-indian-month]")!;
  let loaded = false, turn = 0;
  /** A link can ask for the files of a month. */
  let asked = new URLSearchParams(location.search).get("month");

  /** The count of the pages has other borders than the files, so both stand together. */
  async function showIndian(key: string | undefined) {
    const current = ++turn;
    indian.hidden = true;
    const months = key ? await openMonths(version).catch(() => null) : null;
    if (!key || !months?.has(key)) return;
    try {
      const [summary, counts] = await Promise.all([months.month(key), months.countsFile(key)]);
      if (current !== turn) return;
      const name = monthName.format(new Date(key + "-01"));
      indian.querySelector("[data-indian-count]")!.replaceChildren(element("strong", formatCount(summary.hotspots)),
        ` hotspots in forest or tree cover in ${name}${summary.until ? " so far" : ""}, and ${formatCount(summary.other_land)} on other land.`);
      indian.querySelector("[data-indian-files]")!.replaceChildren(fileRow("Counts for each day and district (CSV)", counts.href, fileSize(counts.bytes)));
      indian.querySelector<HTMLAnchorElement>("[data-indian-map]")!.href = pageHref("map") + "?window=" + key;
      const last = months.downloadDays[key];
      if (last) when.append(` This month is not complete. Its files end with ${dateLabel(last)}.`);
      indian.hidden = false;
    } catch { /* The files above still work. */ }
  }

  button.hidden = false;
  status.textContent = "";
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    if (loaded) {
      picker.hidden = !picker.hidden;
      button.setAttribute("aria-expanded", String(!picker.hidden));
      return;
    }
    button.setAttribute("aria-disabled", "true");
    status.textContent = "Reading the archive manifest…";
    try {
      const periods = await archivePeriods(version);
      const kinds = ["daily", "monthly"] as const;
      if (kinds.every(kind => !periods[kind].size)) {
        button.hidden = true;
        status.textContent = "No daily or monthly files in this snapshot.";
        return;
      }
      const dates = (kind: keyof typeof periods) => [...periods[kind].keys()].sort().reverse();
      const selectedKind = () => period.value as keyof typeof periods;
      function showFiles() {
        const date = selectedKind() === "daily" ? day.value : month.value;
        const rows = periods[selectedKind()].get(date) ?? [];
        when.textContent = date ? archiveTimes(date) : "";
        files.replaceChildren(...rows.map(({ label, href, bytes }) => fileRow(label, href, fileSize(bytes))));
        void showIndian(selectedKind() === "monthly" ? date : undefined);
      }
      function showDays() {
        const isDaily = selectedKind() === "daily";
        dayControl.hidden = !isDaily;
        if (isDaily) day.replaceChildren(...dates("daily").filter(date => date.startsWith(month.value))
          .map(date => new Option(date.slice(-2), date)));
        showFiles();
      }
      function showMonths() {
        const months = [...new Set(dates(selectedKind()).map(date => date.slice(0, 7)))];
        month.replaceChildren(...months.map(date => new Option(monthName.format(new Date(date + "-01")), date)));
        if (asked && months.includes(asked)) month.value = asked;
        asked = null;
        showDays();
      }
      for (const option of period.options) option.disabled = !periods[option.value as keyof typeof periods].size;
      period.value = asked && periods.monthly.has(asked) ? "monthly" : kinds.find(kind => periods[kind].size)!;
      period.addEventListener("change", showMonths);
      month.addEventListener("change", showDays);
      day.addEventListener("change", showFiles);
      showMonths();
      loaded = true;
      picker.hidden = false;
      button.setAttribute("aria-expanded", "true");
      status.textContent = "";
    } catch {
      status.textContent = "The archive manifest is unavailable. Try again.";
    } finally {
      button.removeAttribute("aria-disabled");
    }
  });
  if (asked) button.click();
}

async function loadAreas(panel: HTMLElement, version: PublishedVersion) {
  const areas = await openAreas(version);
  const { index } = areas;
  const files = panel.querySelector<HTMLUListElement>("[data-area-files]")!;
  const state = panel.querySelector<HTMLSelectElement>("#area-download")!;
  const district = panel.querySelector<HTMLSelectElement>("#district-download")!;
  const districtControl = panel.querySelector<HTMLElement>("[data-district-control]")!;
  const year = panel.querySelector<HTMLSelectElement>("#season-download")!;
  const status = panel.querySelector("[data-area-state]")!;
  const years = Object.keys(index.seasons).sort().reverse();
  const seasonLabel = (start: string) => `${start}–${String(Number(start) + 1).slice(-2)}`;
  let districts: Place[] = [];
  let selection = 0;
  let periodSelection = 0;

  async function showFiles() {
    const choice = ++periodSelection;
    const place = districts.find(item => item.lgd_code === district.value)
      ?? index.states.find(item => item.lgd_code === state.value);
    const name = place?.name ?? "India";
    const stamp = year.value;
    try {
      const summary = await areas.href(place ? areas.summaryPath(place) : index.india);
      if (choice !== periodSelection) return;
      const summaryRow = fileRow(`${name} summary (JSON)`, summary, "Checking size…");
      files.replaceChildren(summaryRow);
      void measure(summaryRow, summary);
    } catch {
      if (choice === periodSelection) files.replaceChildren(element("li", "Summary file unavailable.", "reference-meta"));
    }
    if (!stamp || choice !== periodSelection) return;
    try {
      const path = place ? areas.areaSeasonPath(place, await areas.season(stamp)) : index.seasons[stamp];
      const href = await areas.href(path);
      if (choice !== periodSelection) return;
      const seasonRow = fileRow(`${name} ${seasonLabel(stamp)} season (JSON)`, href, "Checking size…");
      files.append(seasonRow);
      void measure(seasonRow, href);
    } catch {
      if (choice === periodSelection) files.append(element("li", "Season file unavailable.", "reference-meta"));
    }
  }

  state.append(new Option("India", ""), ...index.states.map(place => new Option(place.name, place.lgd_code)));
  year.append(...years.map(start => new Option(seasonLabel(start), start)));
  year.disabled = !years.length;
  state.addEventListener("change", async () => {
    const choice = ++selection;
    const place = index.states.find(item => item.lgd_code === state.value);
    districts = [];
    district.replaceChildren();
    districtControl.hidden = true;
    status.textContent = "";
    void showFiles();
    if (!place) return;
    try {
      const list = await areas.districts(place);
      if (choice !== selection || !list.length) return;
      districts = list;
      district.append(new Option("All districts", ""), ...list.map(item => new Option(item.name, item.lgd_code)));
      districtControl.hidden = false;
    } catch {
      if (choice === selection) status.textContent = "District list unavailable.";
    }
  });
  district.addEventListener("change", () => void showFiles());
  year.addEventListener("change", () => void showFiles());
  panel.querySelector<HTMLElement>("[data-area-controls]")!.hidden = false;
  files.hidden = false;
  status.textContent = "";
  void showFiles();
}

function safeLink(label: string, href: string, prose = false) {
  if (!/^https?:\/\//i.test(href)) return label;
  const anchor = link(label, href);
  anchor.toggleAttribute("data-prose-link", prose);
  return anchor;
}

async function loadRights(version: PublishedVersion) {
  const rights = await version.rights();
  const derived = rights.derived_data;
  const rows = rights.upstream.map(item => {
    const terms = element("div");
    terms.append(element("strong", item.terms), element("p", item.credit));
    return [safeLink(item.dataset ?? item.id, item.url), terms];
  });
  const target = document.querySelector<HTMLElement>("[data-rights-table]")!;
  document.querySelector("[data-derived-rights]")!.replaceChildren(
    `Credit ${derived.credit} for derived data (`, safeLink(derived.license, derived.url, true),
    "). Keep source credits and terms with reused data.",
  );
  target.replaceChildren(table("Published source terms and credits", ["Dataset", "Terms and credit"], rows, [], { stacked: "key-value" }));
  target.hidden = false;
  document.querySelector("[data-rights-state]")!.textContent = "";
}

async function showDownloads(panel: HTMLElement, endpoint: string) {
  const loading = panel.querySelector<HTMLElement>("[data-current-state]")!;
  const error = panel.querySelector<HTMLElement>("[data-current-error]")!;
  const archive = panel.querySelector("[data-archive-state]")!;
  const areas = panel.querySelector("[data-area-state]")!;
  const rights = document.querySelector("[data-rights-state]")!;
  loading.hidden = false;
  error.hidden = true;
  archive.textContent = "Reading the publication index…";
  areas.textContent = "Loading place and season files…";
  rights.textContent = "Loading published source credits…";
  let version: PublishedVersion;
  try {
    version = await pagePublication(endpoint);
    loadCurrent(panel, version);
  } catch {
    loading.hidden = true;
    error.hidden = false;
    archive.textContent = "Couldn’t load the archive index.";
    areas.textContent = "Couldn’t load the place and season index.";
    rights.textContent = "Couldn’t load the publication credits.";
    return;
  }

  publishCutoff(panel.closest("main")!, version.snapshot.map_as_of);
  enableArchive(panel, version);
  const metadata = document.querySelector<HTMLElement>("[data-metadata-links]")!;
  metadata.append(link("Latest index (JSON)", pointerUrl(endpoint, location.href).href),
    link("Source freshness (JSON)", version.freshnessUrl), link("Version manifest (JSON)", version.manifestUrl),
    link("Publication rights (JSON)", version.rightsUrl));
  if (version.snapshot.areas) metadata.append(link("Area index (JSON)", version.url(version.snapshot.areas)));
  metadata.hidden = false;
  await Promise.allSettled([
    loadAreas(panel, version).catch(() => { areas.textContent = "Couldn’t load place and season files."; }),
    loadRights(version).catch(() => { rights.textContent = "Couldn’t load the publication credits."; }),
  ]);
}

export function loadDownloads(panel: HTMLElement, endpoint: string) {
  panel.addEventListener("click", event => void saveInlineFile(event, panel));
  panel.querySelector("[data-async-retry]")!.addEventListener("click", () => void showDownloads(panel, endpoint));
  return showDownloads(panel, endpoint);
}
