import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { latLngToCell } from "h3-js";
import { csvFormat } from "d3-dsv";
import { buildAreas } from "./area-fixture.mjs";
import { monthFixture } from "./month-fixture.mjs";
import { writeObject } from "./object-fixture.mjs";

export const fixtureTime = new Date("2026-04-14T10:00:00Z");
export const fixtureRecurrenceLabel = "Based on fire seasons from 2019-20 (from February, partial) to 2025-26 (in progress). 2 complete seasons.";
const firePage = "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAE";
const largeFire = "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAI";
const hour = 3_600_000;
const ages = ["lt_6h", "6h_24h", "1d_3d", "3d_7d"];
const sources = ["firms", "noaa_nodd", "cdse"];
const landscape = [78.38, 22.46];
function point(id, coordinates, age, source, now, admin = false) {
  return {
    type: "Feature", geometry: { type: "Point", coordinates },
    properties: {
      hotspot_id: String(id), observed_at: new Date(now - age * hour).toISOString(),
      source, tree_cover_share: 72.5, confidence: id === 1 ? "55" : ["high", "nominal", "low"][id % 3],
      satellite: source === "cdse" ? "Sentinel-3A" : source === "firms" ? "Terra" : "NOAA-20",
      instrument: source === "cdse" ? "SLSTR" : source === "firms" ? "MODIS" : "VIIRS",
      frp_mw: id === 3 ? 42 : id === 5 ? 3.1 : 18.6,
      state: admin ? "Demo State" : "", state_lgd_code: admin ? "999" : "",
      district: admin ? "Demo District" : "", district_lgd_code: admin ? "9999" : "",
    },
  };
}

/** The marks and outlines the new map draws, for the named points above. */
function fireGroups(now) {
  const at = age => new Date(now - age * hour).toISOString();
  const box = (x, y, size) => [[[[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]]];
  const place = { state: "Demo State", state_lgd_code: "999", district: "Demo District", district_lgd_code: "9999" };
  const group = (id, [lon, lat], members, age, extra) => ({ id, lon, lat, hotspots: members.length, passes: 1, first: at(age + 30),
    last: at(age), tree_cover_share: 73, members, satellites: ["NOAA-20"], ...place, ...extra });
  const day = { hotspots: 1 };
  return { schema_version: 1, as_of: at(0), join_m: 100, groups: [
    group("1", [78.3825, 22.4605], ["1", "5"], 1, { passes: 2, frp_mw_max: 18.6, area_km2: 1.24, event: firePage, large: true,
      outline: box(78.377, 22.457, 0.012), day: { hotspots: 2 } }),
    group("2", [78.48, 22.51], ["2"], 2, { outline: box(78.478, 22.508, 0.004), area_km2: 0.16, day }),
    group("3", [78.34, 22.5], ["3"], 12, { day, satellites: ["Sentinel-3A"] }),
    group("4", [78.4, 22.42], ["4"], 52, { steady: true, passes: 14, outline: box(78.398, 22.418, 0.004), area_km2: 0.16 }),
  ] };
}

export async function buildPublication(dir, mode = "live") {
  if (mode === "missing") {
    await mkdir(dir, { recursive: true });
    return;
  }
  const now = +fixtureTime - (mode === "stale" ? 31 * hour : 0);
  const time = new Date(now).toISOString();
  const version = "synthetic-" + mode;
  const prefix = `v/${version}/`;
  const maps = join(dir, prefix);
  await mkdir(maps, { recursive: true });
  const first = [point(1, landscape, 1, "firms", now, true),
    point(2, [78.48, 22.51], 2, "noaa_nodd", now, true),
    point(3, [78.34, 22.5], 12, "cdse", now, true), point(4, [78.4, 22.42], 52, "firms", now, true)];
  const duplicate = point(5, [78.385, 22.461], 1, "firms", now, true);
  const clustered = [[78.38, 22.46], [76.62, 11.55], [92.72, 23.48], [84, 18.5], [80.3, 24.4],
    [74.8, 15.65], [86.9, 22.1], [73.3, 20.8], [77.2, 13.9], [94.1, 25.4], [77, 29.1],
    [73.7, 25.7], [82.5, 25.1], [79.5, 11.1], [93.4, 27.1]];
  // Deterministic spread across wire formats, age, duplicate cell counts and zooms.
  let seed = 76;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const extras = Array.from({ length: 7400 }, (_, i) => {
    const [x, y] = clustered[i % clustered.length];
    return point(i + 10, [x + (random() - 0.5) * 1.2, y + (random() - 0.5) * 0.94],
      3 + random() * 154, sources[i % 3], now, i % 15 === 0);
  });
  const points = mode === "empty" ? [] : [...first, duplicate, ...extras];
  const day = { type: "FeatureCollection", features: points.filter(p => Date.parse(p.properties.observed_at) > now - 24 * hour) };
  const week = { type: "FeatureCollection", features: points };
  const dayJson = JSON.stringify(day);
  await writeFile(join(maps, "hotspots-24h.geojson"), dayJson);
  if (mode === "live") {
    if (process.env.FIRE_MAP_FIXTURE_EXPORT) {
      await writeFile(join(process.env.FIRE_MAP_FIXTURE_EXPORT, "hotspots-7d.geojson"),
        JSON.stringify({ ...week, features: [...first, ...extras.filter(p => p.properties.hotspot_id % 25 === 0)] }));
    } else {
      await copyFile(new URL("./fixtures/hotspots-7d.fgb", import.meta.url), join(maps, "hotspots-7d.fgb"));
    }
  }
  const h3 = {};
  let overviewBytes = 0;
  for (const resolution of [3, 4, 5, 6]) {
    const counts = new Map();
    for (const [i, { properties: p, geometry }] of points.entries()) {
      const [lng, lat] = geometry.coordinates;
      const id = latLngToCell(lat, lng, resolution);
      const age = (now - Date.parse(p.observed_at)) / hour;
      const bucket = ages[age < 6 ? 0 : age < 24 ? 1 : age < 72 ? 2 : 3];
      for (const classification of ["in_tree_cover", i % 2 ? "outside_tree_cover" : "unclassified"]) {
        const key = [id, classification, p.source, bucket].join(",");
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    // Fixed heat sites can count in the H3 aggregates while being masked from the points.
    if (mode === "live") {
      const heatSite = [latLngToCell(30, 73, resolution), "in_tree_cover", "firms", "lt_6h"].join(",");
      counts.set(heatSite, (counts.get(heatSite) ?? 0) + 4);
    }
    const rows = [...counts].map(([key, value]) => [...key.split(","), value]);
    const data = JSON.stringify({ resolution, columns: ["h3_cell", "tree_cover_class", "source", "age", "count"], rows });
    if (resolution === 3) overviewBytes = gzipSync(data).length;
    const file = `h3-r${resolution}.json`;
    h3[resolution] = prefix + file;
    await writeFile(join(maps, file), data);
  }
  const daily = new Map();
  for (const { geometry, properties: p } of points) {
    const date = p.observed_at.slice(0, 10);
    if (!daily.has(date)) daily.set(date, []);
    daily.get(date).push({
      ...p, longitude: geometry.coordinates[0], latitude: geometry.coordinates[1],
      satellite: p.source === "cdse" ? "Sentinel-3A" : "NOAA-20", scan_m: 375, track_m: 390, frp_mw: p.hotspot_id === "1" ? 18.4 : 18.6,
      source_records: JSON.stringify([{ id: p.hotspot_id, source: p.source, product: "Synthetic VIIRS",
        satellite: "NOAA-20", observed_at: p.observed_at }]),
    });
  }
  const files = {};
  for (const [date, records] of daily) {
    const path = `daily/${date}/points.csv`;
    await mkdir(join(maps, "daily", date), { recursive: true });
    const csv = csvFormat(records);
    await writeFile(join(maps, path), csv);
    files[path] = { bytes: Buffer.byteLength(csv) };
    const readme = `daily/${date}/README.txt`;
    const notice = "Synthetic notices and credits\n";
    await writeFile(join(maps, readme), notice);
    files[readme] = { bytes: Buffer.byteLength(notice) };
  }
  if (mode === "live") {
    const month = time.slice(0, 7);
    const monthly = `monthly/${month}/points.csv`;
    const csv = csvFormat([...daily.values()].flat());
    await mkdir(join(maps, "monthly", month), { recursive: true });
    await writeFile(join(maps, monthly), csv);
    files[monthly] = { bytes: Buffer.byteLength(csv) };
  }
  const asOf = new Date(now - 3_720_000).toISOString();
  const feeds = ["firms", "noaa_nodd"].map((source, i) => ({
    source, kind: "poll", product: "Synthetic",
    status: mode === "stale" && i === 0 ? "failed" : "succeeded",
    last_success_at: new Date(now - (i + 1) * 60_000).toISOString(), newest_observation_at: asOf,
  }));
  const rights = {
    notice: "In an emergency in India, call 112. To report a fire, contact the local forest department.",
    derived_data: { credit: "Open FIMRA Fire Map", license: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
    upstream: [{ id: "firms", dataset: "NASA FIRMS", credit: "Data from NASA FIRMS, part of NASA LANCE, operated by NASA ESDIS.",
      terms: "Open with citation", url: "https://www.earthdata.nasa.gov/data/tools/firms" },
    { id: "cdse", dataset: "Copernicus Sentinel-3 SLSTR", credit: mode === "empty" ? "No Copernicus Sentinel-3 observations in this snapshot." :
      "Contains modified Copernicus Sentinel data 2025–2026.",
      terms: "Free to use with attribution", url: "https://dataspace.copernicus.eu/terms-and-conditions" }],
  };
  await writeFile(join(maps, "freshness.json"), JSON.stringify({
    feeds, as_of: time, enabled_sources: { firms: true, noaa_nodd: true, cdse: true, lsasaf: false },
  }));
  await writeFile(join(maps, "rights.json"), JSON.stringify(rights));
  if (mode === "live") await writeFile(join(maps, "hotspot-events.json"), JSON.stringify({ 1: firePage }));
  if (mode === "live") await writeFile(join(maps, "fire-groups.json"), JSON.stringify(fireGroups(now)));
  if (mode === "live") await writeOutside(maps, prefix);
  await writeFile(join(maps, "manifest.json"), JSON.stringify({ files }));
  await writeFile(join(maps, "downloads.json"), JSON.stringify(
    Object.fromEntries(Object.entries(files).map(([path, { bytes }]) => [path, bytes]))));
  if (mode === "live") {
    const basemap = join(dir, "basemap");
    const terrain = {};
    await mkdir(basemap, { recursive: true });
    for (const layer of ["terrain", "tree"]) {
      const name = `synthetic-${layer}.pmtiles`;
      await copyFile(new URL(`./fixtures/${name}`, import.meta.url), join(maps, name));
      terrain[layer] = prefix + name;
    }
    await writeFile(join(basemap, "latest.json"), JSON.stringify({ version, ...terrain }));
    const india = {};
    for (const layer of ["base", "places", "canopy"]) {
      const name = `synthetic-india-${layer}.pmtiles`;
      await copyFile(new URL(`./fixtures/${name}`, import.meta.url), join(maps, name));
      india[layer] = prefix + name;
    }
    await writeFile(join(maps, "labels.json"), JSON.stringify({ version, credit: "Synthetic boundaries",
      states: [[999, "Demo State", 77.5, 22.5], [98, "Quiet And Still Territory", 75.5, 29.5]],
      districts: [[9999, "Demo District", 78.41, 22.45, 999], [10000, "Second District", 78, 22.15, 999]] }));
    await mkdir(join(basemap, "india"), { recursive: true });
    await writeFile(join(basemap, "india/latest.json"), JSON.stringify({ version, ...india, labels: prefix + "labels.json" }));
  }
  if (mode === "live") await buildAreas(maps, time, day.features.length, 300);
  if (mode === "live") {
    const recurrence = join(maps, "areas/recurrence");
    await mkdir(join(recurrence, "district"), { recursive: true });
    await writeFile(join(recurrence, "index.json"), JSON.stringify({
      schema_version: 1, tiles: "areas/recurrence/grid.pmtiles", india: { seasons: 2, years: 4 },
      coverage: { first_year: 2020, last_year: 2026, satellites_by_year: {
        2020: ["Suomi NPP"], 2021: ["Suomi NPP", "NOAA-20"], 2023: ["NOAA-20", "NOAA-21"],
        2024: ["NOAA-20"], 2025: ["NOAA-21"], 2026: ["NOAA-21"],
      }, seasons: [
        { id: 2019, label: "2019-20", first_day: "2020-02-01", last_day: "2020-06-30", complete: false, status: "partial" },
        { id: 2020, label: "2020-21", first_day: "2020-11-01", last_day: "2021-06-30", complete: true, status: "complete" },
        { id: 2023, label: "2023-24", first_day: "2023-11-01", last_day: "2024-06-30", complete: true, status: "complete" },
        { id: 2025, label: "2025-26", first_day: "2025-11-01", last_day: "2026-04-13", complete: false, status: "in progress" },
      ], complete_seasons: 2 },
    }));
    await writeFile(join(recurrence, "district/9999.json"), JSON.stringify({ seasons: 1, years: 2 }));
    await copyFile(new URL("./fixtures/synthetic-recurrence.pmtiles", import.meta.url), join(recurrence, "grid.pmtiles"));
  }
  const pointer = JSON.stringify({
    version, generated_at: fixtureTime.toISOString(), map_as_of: time, h3, rights: prefix + "rights.json",
    freshness: prefix + "freshness.json", manifest: prefix + "manifest.json", points_24h: prefix + "hotspots-24h.geojson",
    points_7d: prefix + "hotspots-7d.fgb",
    points_7d_bytes: mode === "live" ? 68_000 : undefined,
    downloads: prefix + "downloads.json",
    ...(mode === "live" && { areas: prefix + "areas/index.json", state_directory: prefix + "areas/states.json",
      recurrence: prefix + "areas/recurrence/index.json", hotspot_events: prefix + "hotspot-events.json",
      fire_groups: prefix + "fire-groups.json", official_alerts: prefix + "official-alerts.json",
      official_alert_areas: prefix + "official-alert-areas.json",
      months: await monthFixture(dir, writeObject),
      weather_forecast: prefix + "forecast/index.json", forest_units: prefix + "forest/index.json" }),
    map_budget: { overview_initial: true, points_24h_initial: true,
      overview_gzip_bytes: overviewBytes, points_24h_gzip_bytes: mode === "oversize" ? 85_000 : gzipSync(dayJson).length },
  });
  await writeFile(join(dir, "latest.json"), pointer);
  if (mode === "live") await writeHospitals(dir);
  await mkdir(join(dir, "areas"), { recursive: true });
  await writeFile(join(dir, "areas/latest.json"), pointer);
}

/** Official alerts, the weather forecast and forest names, which come from other agencies. */
async function writeOutside(maps, prefix) {
  const official = (id, text, expires, districts = [], shapes = 0) => ({
    id, sender: "Demo Forest Agency", event: "Pre Fire Alert", headline: text, instruction: "Keep vigilant.", area: "Demo State",
    sent: "2026-04-13T10:00:00Z", effective: "2026-04-13T10:00:00Z", expires, states: ["999"], districts, shapes,
    url: `https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=${id}`,
  });
  await writeFile(join(maps, "official-alerts.json"), JSON.stringify({ schema_version: 1, items: [
    official("100000001", "Demo message about a high likelihood of forest fire.", "2026-04-20T10:00:00Z"),
    official("100000002", "Demo message for another district.", "2026-04-20T10:00:00Z", ["9998"], 2),
    official("100000003", "Demo message that has ended.", "2026-04-14T09:00:00Z"),
  ] }));
  const square = (lon, lat) => [[[lon, lat], [lon + .05, lat], [lon + .05, lat + .05], [lon, lat + .05], [lon, lat]]];
  await writeFile(join(maps, "official-alert-areas.json"), JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature",
    properties: { id: "100000002" }, geometry: { type: "MultiPolygon", coordinates: [square(78.6, 23.5), square(78.65, 23.5)] } }] }));
  const shared = { schema_version: 1, cycle_at: "2026-04-13T00:00:00Z", days: ["2026-04-13", "2026-04-14", "2026-04-15"],
    fields: ["temperature_max_c", "rh_min_pct", "wind_max_km_h", "wind_from_deg", "gust_max_km_h", "rain_mm"] };
  await mkdir(join(maps, "forecast"), { recursive: true });
  await writeFile(join(maps, "forecast/20-76.json"), JSON.stringify({ ...shared, cells: Object.fromEntries(
    ["78.25", "78.50"].map(lon => [`22.50,${lon}`, [[30, 40, 5, 0, 9, 3], [36, 14, 18, 271, 31, 0], [34, 22, 12, 90, 11, 1.4]]])) }));
  await writeFile(join(maps, "forecast/index.json"), JSON.stringify({ ...shared, step: .25, tile_degrees: 4,
    tiles: { "20-76": `${prefix}forecast/20-76.json` } }));
  await mkdir(join(maps, "forest"), { recursive: true });
  await writeFile(join(maps, "forest/A.json"), JSON.stringify({ schema_version: 1, fires: {
    [largeFire]: { beat: "Demo South", range: "Lake", division: "Demo Hills", recorded: true } } }));
  await writeFile(join(maps, "forest/index.json"), JSON.stringify({ schema_version: 1, credit: "Forest names: demo register.",
    fires: { A: `${prefix}forest/A.json` } }));
}

/** A made-up list of public hospitals. */
async function writeHospitals(dir) {
  const release = "v/hospitals-demo-v1";
  await mkdir(join(dir, release), { recursive: true });
  await mkdir(join(dir, "hospitals"), { recursive: true });
  await writeFile(join(dir, release, "20-76.json"), JSON.stringify({ schema_version: 1, hospitals: [
    ["Demo Bazar", 1, 78.6, 22.5], ["Demo Far Town", 1, 79.6, 22.5], ["Demo Hill", 1, 78.4, 22.8], ["Demo Lake", 1, 78.1, 22.2], ["Demo Nagar", 0, 78.4, 22.4],
  ] }));
  await writeFile(join(dir, "hospitals/latest.json"), JSON.stringify({
    schema_version: 1, updated: "2025", credit: "Demo health register", licence: "https://www.data.gov.in/Godl",
    kinds: ["District hospital", "Community health centre"], tile_degrees: 4, states: ["9001"], tiles: { "20-76": `${release}/20-76.json` },
  }));
}
