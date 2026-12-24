import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeObject } from "./object-fixture.mjs";

export const dossierIds = {
  sighting: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAA",
  tracked: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAE",
  large: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAI",
  heat: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAM",
  alias: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAQ",
  secondAlias: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAU",
  retired: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAAY",
  absent: "IN-2026-AAAAAAAAAAAAAAAAAAAAAAAAA4",
  archive: "IN-2025-AAAAAAAAAAAAAAAAAAAAAAAAAA",
  olderLarge: "IN-2025-AAAAAAAAAAAAAAAAAAAAAAAAAE",
};

async function write(dir, path, data) {
  const file = join(dir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}


// Synthetic pictures of one area on two dates.
const opticalImages = [
  "UklGRsQAAABXRUJQVlA4WAoAAAAQAAAAFwAADwAAQUxQSCEAAAABDzD/ERFCTdtI0kJfaAvlIFz5n+tjENH/DJKi0Rkcng8AVlA4IHwAAADwBACdASoYABAAPpE4l0eloyIhMAgAsBIJY12bY5Qb/9UDj/XW+5QQ5Vgu/8CupAAA/uxokBz3DHOf3N3nYYzT5Yw0pR9U/i9VgU/2l2tTXCUQ4xndNpB8G9aMHbO9Reikkwr0U2ZGtVcFgO4AEAhyayBxQScIJBBVAAAA",
  "UklGRs4AAABXRUJQVlA4WAoAAAAQAAAAFwAADwAAQUxQSCEAAAABDzD/ERFCTdtI0kJfaAvlIFz5n+tjENH/DJKi0Rkcng8AVlA4IIYAAACQBACdASoYABAAPpE6l0eloyIhMAgAsBIJZF2G18CrNsBHf119/qkTxWeG6gAA/u1mwEqsSkIdVajHpvn4eReyxDDbgybJMnkU6m+XrPb++Xr+qlX2BaHU9VdYoKTPw+ul7uBISsI4Z1P+EQwUkZUZvXAVXWv3QjX69/sY/d7/5fY6oGAAAA==",
].map(image => Buffer.from(image, "base64"));

async function opticalFixture(dir, path, dates) {
  const folder = join(dir, path, "imagery");
  await mkdir(folder, { recursive: true });
  async function asset(data, extension) {
    const name = createHash("sha256").update(data).digest("hex") + extension;
    await writeFile(join(folder, name), data);
    return name;
  }
  const crop = async (index) => ({
    collection: "sentinel-2-c1-l2a", acquired_at: dates[index], quality: .9,
    pictures: { natural: await asset(opticalImages[index % 2], ".webp"), heat: await asset(opticalImages[(index + 1) % 2], ".webp") },
    credit: "Contains modified Copernicus Sentinel data 2026.",
  });
  const manifest = { schema_version: 2, width: 24, height: 16, bounds: [78.31, 22.42, 78.44, 22.49],
    crops: { before: await crop(0), during: await crop(1), after: await crop(2) } };
  return "imagery/" + await asset(JSON.stringify(manifest), ".json");
}

export async function buildDossiers(dir, addressed = false) {
  const days = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
  const date = day => `2026-11-${String(day).padStart(2, "0")}T08:23:00Z`;
  const outline = offset => ({ type: "Polygon", coordinates: [[
    [78.330 + offset, 22.440], [78.349 + offset, 22.442], [78.356 + offset, 22.453],
    [78.374 + offset, 22.457], [78.370 + offset, 22.468], [78.351 + offset, 22.464],
    [78.345 + offset, 22.454], [78.330 + offset, 22.440],
  ], [[78.352 + offset, 22.457], [78.359 + offset, 22.459], [78.357 + offset, 22.461],
    [78.352 + offset, 22.457]]] });
  const pass = (day, i) => ({ observed_at: date(day), satellite: ["NOAA-20", "NOAA-21"][i % 2],
    viirs_count: i + 3, outline: outline(i * .018) });
  const imageryDay = day => ({
    date: date(day).slice(0, 10),
    snapshots: [
      "VIIRS_NOAA20_CorrectedReflectance_TrueColor",
      "MODIS_Aqua_CorrectedReflectance_TrueColor",
      "VIIRS_NOAA20_CorrectedReflectance_BandsM11-I2-I1",
    ].map(layer => {
      const params = new URLSearchParams({ REQUEST: "GetSnapshot", TIME: date(day).slice(0, 10),
        BBOX: "22.420,78.310,22.488,78.448", CRS: "EPSG:4326", FORMAT: "image/png",
        WIDTH: "480", HEIGHT: "256", LAYERS: layer });
      return { layer, url: `https://wvs.earthdata.nasa.gov/api/v1/snapshot?${params}` };
    }),
  });
  const meteosatRows = Array.from({ length: 48 }, (_, i) => ({
    observed_at: new Date(Date.UTC(2026, 10, 10, 8, 15 * i)).toISOString(),
    pixel_count: 2, sum_mw: i === 0 ? 49 : i + 64.9, missing_frp_count: i % 4 === 1 ? 1 : 0,
  }));
  const meteosatCredit = {
    id: "lsasaf", dataset: "EUMETSAT LSA SAF SEVIRI FRP",
    credit: "Contains modified EUMETSAT Meteosat-9 MSG-IODC FRP-PIXEL data 2026.",
    acknowledgement: "Data source: EUMETSAT LSA SAF, MSG-IODC Fire Radiative Power – Pixel (FRP-PIXEL, Demonstration). Open FIMRA grouped the satellite detections into events and computed the published statistics. Source data licensed by EUMETSAT under CC BY 4.0.",
    changes: "Open FIMRA excluded persistent and ambiguous pixels and added the available power readings from each fire's linked pixels within each 15-minute scan.",
    url: "https://lsa-saf.eumetsat.int/en/data/products/fire-products/",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    disclaimer_url: "https://lsa-saf.eumetsat.int/en/data/data-access/",
    consortium_url: "https://lsa-saf.eumetsat.int/en/about/about-us/",
  };
  const records = {};
  const items = [];
  for (const [name, id] of Object.entries(dossierIds)) {
    if (name === "absent") continue;
    const count = { sighting: 1, tracked: 2, large: 4, heat: 12, archive: 2, olderLarge: 6 }[name];
    const tier = name === "heat" ? "persistent_stationary_heat" : name === "archive" ? "tracked" : name === "olderLarge" ? "large" : name;
    const key = (Object.keys(records).length + 16).toString(16).padStart(64, "0");
    const path = `v/${key}/events/${id}/`;
    records[id] = key;
    if (name === "retired") continue;
    if (name === "alias" || name === "secondAlias") {
      const survivor = name === "alias" ? dossierIds.secondAlias : dossierIds.large;
      await write(dir, path + "summary.json", { schema_version: 1, id, kind: "merged", survivor, revision: 2 });
      continue;
    }
    const passes = days.slice(0, count).map(pass);
    if (name === "heat") passes.forEach(row => { row.outline = outline(0); });
    const readings = passes.map((p, i) => ({
      instrument: "VIIRS", satellite: p.satellite, source: "noaa_nodd", product: "VIIRS_NOAA20_EFIRE",
      observed_at: p.observed_at, median_mw: i + 3.5, max_mw: i + 4.8, sum_mw: i + 11.2,
      valid_count: p.viirs_count - 1, missing_count: 1,
    }));
    const summary = {
      schema_version: 1, kind: "event", id, revision: 3, revision_reason: "coverage", tier,
      tracking_version: "synthetic-v1", first_seen: passes[0].observed_at, last_seen: passes.at(-1).observed_at,
      district_name: "Example", district_lgd_code: 9123, state_name: name === "olderLarge" ? "Sample State" : "Demo State", state_lgd_code: 9001,
      viirs_count: passes.reduce((sum, row) => sum + row.viirs_count, 0),
      tree_cover_share: .75, pass_count_by_sensor: { VIIRS: count }, frp_by_sensor: {},
      status: tier === "large" ? { key: "firePass.notSeenClear.other", count: 2 } :
        tier === "tracked" ? { key: "firePass.notSeen.other", count: 3 } : { key: "fireEvent.seenLastPass", count: 0 },
      footprint: { file: "outline.geojson", partial: false },
      dossier: {
        version: 1,
        // Older records keep the combined outline in a file of its own.
        overview: name === "tracked" ? undefined : outline(.06),
        passes: tier !== "sighting" ? { rows: passes, partial: false } : undefined,
        frp: { rows: readings, partial: false },
        meteosat: tier === "large" ? {
          slot_minutes: 15, pixel_count: 100, first_detected_at: "2026-11-10T07:30:00Z",
          last_detected_at: meteosatRows.at(-1).observed_at, rows: meteosatRows, partial: true,
        } : undefined,
        coverage: tier === "large"
          ? { sky_counts: { clear: 2, cloudy: 1, unknown: 1 }, delivered_no_detection: 4, missed_or_not_delivered: 1,
            not_seen_passes: [[14, "07:58", "NOAA-20"], [14, "20:41", "NOAA-21"], [15, "07:39", "NOAA-20"], [15, "08:28", "NOAA-21"]]
              .map(([day, time, satellite]) => [date(day).slice(0, 11) + time + "Z", satellite]) }
          : { cloud: "unknown", delivered_no_detection: tier === "tracked" ? 3 : 0, missed_or_not_delivered: 1 },
        progression: tier === "large" ? { steps: [
          { from_at: date(7), to_at: date(8), sector: "E", bearing_deg: [64, 109],
            distance_km: [1.7, 2.56], rate_km_per_day: [1.7, 2.56] },
          { from_at: date(8), to_at: date(9), sector: "E", bearing_deg: [71, 114],
            distance_km: [.82, 1.4], rate_km_per_day: [.82, 1.4] },
        ] } : undefined,
        context: name === "tracked" ? undefined : {
          sampling_version: "synthetic-v1", sampled_footprints: 3,
          settlement_band: name === "large" ? "2_to_5_km" : undefined,
          terrain: { elevation_m: [422, 768], slope_deg: [5.3, 27.3], aspect_deg: [348, 73] },
          land_cover_shares: { 10: .731, 20: .12, 30: .05, 40: .04, 50: 0, 60: .019,
            70: 0, 80: 0, 90: 0, 95: 0, 100: 0, unmapped: .04 },
        },
        fixed_heat: tier === "large" ? { band: "2_to_5_km", version: "synthetic-v1" } : undefined,
        weather_file: tier === "large" ? "weather.json" : undefined,
        imagery: tier === "large" || tier === "tracked" ? {
          before: imageryDay(6), after: imageryDay(days[count - 1] + 1),
          credit: "We acknowledge the use of imagery provided by services from NASA's Global Imagery Browse Services (GIBS), part of NASA's Earth Science Data and Information System (ESDIS).",
        } : undefined,
        history: [
          { revision: 3, reason: "coverage", recorded_at: date(19) },
          { revision: 2, reason: "late_data", recorded_at: date(16) },
          { revision: 1, reason: "initial", recorded_at: date(7) },
        ],
        credits: [{ dataset: "NOAA JPSS VIIRS Enterprise Active Fire", credit: "NOAA/NESDIS via NOAA Open Data Dissemination (NODD)." }],
      },
    };
    if (tier === "large") {
      summary.dossier.credits.push(meteosatCredit);
      summary.dossier.optical_imagery = await opticalFixture(dir, path, [date(6), date(13), date(20)]);
    }
    if (name === "large") summary.dossier.credits.push({
      id: "ghsl", dataset: "Global Human Settlement Layer (GHSL)",
      credit: "© European Union. GHS-BUILT-S R2023A, European Commission, Joint Research Centre (JRC).",
      citation_url: "https://doi.org/10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA",
      methodology_url: "https://doi.org/10.1080/17538947.2024.2390454",
      license_url: "https://creativecommons.org/licenses/by/4.0/",
    });
    if (name === "archive" || name === "olderLarge") {
      delete summary.dossier;
      summary.first_seen = "2025-01-07T08:23:00Z";
      summary.last_seen = "2025-01-08T08:23:00Z";
    }
    if ((tier === "tracked" && name !== "archive") || tier === "large") {
      items.push({ ...Object.fromEntries(["id", "tier", "state_name", "district_name", "first_seen", "last_seen", "viirs_count"]
        .map(key => [key, summary[key]])), location: [77.18, 22.19] });
    }
    await write(dir, path + "summary.json", summary);
    await write(dir, path + "outline.geojson", outline(.06));
    if (tier === "large") await write(dir, path + "weather.json", {
      source: "era5_land",
      credit: "Contains modified Copernicus Climate Change Service information 2026.",
      sample_count: 4, wind_speed_min_m_s: 3.2, wind_speed_max_m_s: 7.4,
      wind_from: { start_deg: 27, clockwise_span_deg: 24 }, rh_min_pct: 39,
      temperature_max_c: 34, rain_24h_mm: 0, rain_72h_mm: 1.5,
      rain_end_at: date(10),
    });
  }
  const ground = await writeObject(dir, "ground-reports.json", JSON.stringify({
    schema_version: 1, event_id: dossierIds.large,
    reports: [{ agency: "Example Agency", outcome: "vegetation_fire", verified_on: "2000-06-30", area_class: "under_1_ha" }],
  }));
  const ground_reports = { [dossierIds.large]: ground.path };
  const put = async (name, value) => (await writeObject(dir, name, JSON.stringify(value))).path;
  const directory = await put("directory.json", { schema_version: 1, items });
  // The portal and Fire Map fixtures use an April snapshot. Dossier details
  // and the directory use a November snapshot to exercise prior-season pages.
  const listing = { schema_version: 1, truncated: false, items: [{
    id: dossierIds.large, tier: "large", last_seen: "2026-04-14T09:00:00Z",
    state_name: "Demo State", district_name: "Demo District", district_lgd_code: 9999, state_lgd_code: 999,
    location: [77.18, 22.19], viirs_count: 16,
  }, {
    id: dossierIds.tracked, tier: "tracked", last_seen: "2026-04-13T09:00:00Z",
    state_name: "Demo State", district_name: "Second District", district_lgd_code: 10000, state_lgd_code: 999,
    location: [77.21, 22.33], viirs_count: 1,
  }] };
  const catalogue = {
    schema_version: 1,
    directory,
    listing: await put("listing.json", listing),
    home: await put("home.json", listing),
  };
  const snapshot = { map_as_of: date(19), generated_at: date(19) };
  if (addressed) {
    const leaf = await put("id.json", { ids: records, weather: [dossierIds.large], ground_reports });
    const branch = await put("id.json", { prefixes: { "00": leaf } });
    const index = await put("id-index.json", { prefixes: { "00": branch } });
    await write(dir, "events/latest.json", { ...snapshot, events: { ...catalogue, id_index: index } });
    return;
  }
  const index = `v/${"f".repeat(64)}/events/id/`;
  await write(dir, "events/latest.json", { ...snapshot, events: { ...catalogue, id_index: index, id_split_prefixes: ["00"] } });
  await write(dir, index + "00.json", { split: true });
  await write(dir, index + "0000.json", { ids: records, weather: [dossierIds.large], ground_reports });
}
