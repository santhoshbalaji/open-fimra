import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function buildAreas(maps, cutoff, dayCount, weekCount) {
  const state = { name: "Demo State", lgd_code: "999", slug: "demo-state-999", url: "/places/demo-state-999",
    map_bounds: [76, 21, 79, 24] };
  const quiet = { name: "Quiet And Still Territory", lgd_code: "98", slug: "quiet-territory-98", url: "/places/quiet-territory-98", map_bounds: [75, 29, 76, 30] };
  const otherStates = Array.from({ length: 34 }, (_, i) => {
    // One has the code that the picture tiles hold.
    const lgd_code = i ? String(9001 + i) : "99";
    const slug = `synthetic-territory-${lgd_code}`;
    return { name: `Synthetic Territory ${lgd_code}`, lgd_code, slug, url: "/places/" + slug };
  });
  const states = [state, quiet, ...otherStates];
  const districts = ["Demo District", "Second District"].map((name, index) => {
    const code = String(9999 + index);
    const slug = name.toLowerCase().replaceAll(" ", "-") + "-" + code;
    return { name, lgd_code: code, slug, url: state.url + "/" + slug, state_lgd_code: state.lgd_code, state_name: state.name,
      map_bounds: index ? [77.8, 22, 78.2, 22.3] : [78.3, 22.36, 78.52, 22.54] };
  });
  // Two districts of another state. One has the code of a state, and the other a code with a common name in district-names.ts.
  const [far] = otherStates.slice(1);
  const farDistricts = [["Still District", "98"], ["Shoreline District", "449"]].map(([name, lgd_code]) => {
    const slug = name.toLowerCase().replaceAll(" ", "-") + "-" + lgd_code;
    return { name, lgd_code, slug, url: far.url + "/" + slug, state_lgd_code: far.lgd_code, state_name: far.name, map_bounds: [79.4, 12, 79.9, 12.4] };
  });
  const nights = [8, 7, 3, 0, 22, 45, 10, 5, 5, 2, 0, 15];
  const daily = nights.map((count, i) => [`2026-04-${String(i + 3).padStart(2, "0")}`, [count, count * 2, count]]);
  const dailyShare = share => daily.map(([day, [count]]) => {
    const selected = share(count);
    return [day, [selected, selected * 2, selected]];
  });
  const farCount = count => Math.floor(count / 5);
  const demoCount = count => count - farCount(count);
  const firstCount = count => Math.floor(demoCount(count) / 2);
  const power = {
    viirs: { observations: 35, with_frp: 32, min_mw: 3.2, max_mw: 43.1, median_mw: 12.5 },
    slstr: { observations: 11, with_frp: 0, min_mw: null, max_mw: null },
  };
  const periods = (day, week, season) => Object.fromEntries(
    [["last_24h", day, 1], ["last_7d", week, 5], ["season_to_date", season, 19]].map(([key, count, observed]) => [
      key, { map_detections: count, all_land_detections: count * 2, observed_fire_days: count ? observed : 0,
        frp_by_sensor_family: count ? power : {} },
    ]));
  const summary = (place, counts, top, bins = daily) => ({ place, periods: periods(...counts), daily: bins, top_areas: top });
  const stateTop = { last_24h: [["999", 25]], last_7d: [["999", 80]], season_to_date: [["999", 412]] };
  const districtTop = {
    last_24h: [["9999", 19], ["10000", 6]], last_7d: [["9999", 53], ["10000", 27]],
    season_to_date: [["10000", 219], ["9999", 193]],
  };
  const files = {
    "areas/india/summary.json": {
      ...summary({ name: "India" }, [dayCount, weekCount, 6400], stateTop),
      top_districts: Object.fromEntries(Object.entries(districtTop).map(([key, ranks]) =>
        [key, ranks.map(([code, count]) => [districts.find(place => place.lgd_code === code), count])])),
    },
    "areas/state/999/summary.json": summary(state, [25, 80, 412], districtTop, dailyShare(demoCount)),
    "areas/state/98/summary.json": summary(quiet, [0, 0, 0], { last_24h: [], last_7d: [], season_to_date: [] }, []),
    "areas/state/999/districts.json": { places: districts },
    "areas/state/98/districts.json": { places: [] },
    "areas/district/9999/summary.json": summary(districts[0], [19, 53, 193], undefined, dailyShare(firstCount)),
    "areas/district/10000/summary.json": summary(districts[1], [6, 27, 219], undefined, dailyShare(count => demoCount(count) - firstCount(count))),
  };
  for (const place of otherStates) {
    const top = Object.fromEntries(["last_24h", "last_7d", "season_to_date"].map((period, i) =>
      [period, place === far ? farDistricts.map(district => [district.lgd_code, i + 1]) : []]));
    files[`areas/state/${place.lgd_code}/summary.json`] = summary(place, place === far ? [2, 4, 6] : [0, 0, 0], top,
      place === far ? dailyShare(farCount) : []);
    files[`areas/state/${place.lgd_code}/districts.json`] = { places: place === far ? farDistricts : [] };
  }
  for (const [i, place] of farDistricts.entries()) files[`areas/district/${place.lgd_code}/summary.json`] = summary(place, [1, 2, 3],
    undefined, dailyShare(count => Math.floor((farCount(count) + i) / 2)));
  files["areas/states.json"] = {
    schema_version: 1, as_of: cutoff, periods: ["last_24h", "last_7d", "season_to_date"],
    rows: states.map(place => [place, ...(place === state ? [25, 80, 412] : place === far ? [2, 4, 6] : [0, 0, 0])]),
  };
  const years = [2023, 2024, 2025];
  const seasons = {};
  for (const year of years) {
    const current = year === 2025;
    const coverage = {
      start: `${year}-11-01`, end_exclusive: `${year + 1}-07-01`, archive_start_utc: "2024-02-01T00:00:00Z",
      complete_days_end_exclusive: current ? cutoff.slice(0, 10) : `${year + 1}-07-01`,
      in_progress_day: current ? cutoff.slice(0, 10) : null,
      partial: year !== 2024,
      partial_reasons: current ? ["season_in_progress", "known_source_gaps"] : year === 2023 ? ["archive_starts_during_season"] : [],
      known_source_gaps: current ? [{ reason: "unresolved_archive_windows", from: "2026-04-05T00:00:00Z", to: "2026-04-05T04:00:00Z" }] : [],
      comparison: {
        satellites: ["NOAA-20", "NOAA-21"], previous_start_year: year - 1,
        matched_days: 5, current_ranges: [[`${year}-11-01`, `${year}-11-06`]],
        previous_ranges: [[`${year - 1}-11-01`, `${year - 1}-11-06`]],
      },
    };
    const bins = (factor = 1) => ({
      start_year: year, monthly: ["11", "12", "01", "02", "03", "04", "05", "06"].map((month, i) => {
        const count = [21, 37, 15, 75, 180, 120, 70, 30][i] * factor;
        return [`${i < 2 ? year : year + 1}-${month}`, (year === 2023 && i < 3) || (current && i > 5)
          ? null : [count, count * 2, count]];
      }),
      weekly_comparable: Array.from({ length: current ? 24 : 35 }, (_, i) =>
        year === 2023 && i < 14 ? null : Math.round((20 + 60 * Math.exp(-(((i - 20) / 5) ** 2)) - (year - 2023) * 5) * factor)),
      comparison: { viirs_map_detections: 11 * factor, previous_viirs_map_detections: 17 * factor },
    });
    const path = `seasons/${year}/summary.json`;
    seasons[year] = path;
    files[path] = { ...bins(20), coverage, area_season_template: "areas/{kind}/{lgd}/seasons/{start_year}.json" };
    for (const place of [...states, ...districts, ...farDistricts]) {
      files[`areas/${place.state_lgd_code ? "district" : "state"}/${place.lgd_code}/seasons/${year}.json`]
        = bins([state, otherStates[0], ...districts].includes(place) ? 1 : 0);
    }
  }
  // District index threshold: this season's count does not decide which pages are listed.
  files["areas/district/98/seasons/2024.json"].monthly[0][1] = [49, 49, 49];
  files["areas/district/449/seasons/2024.json"].monthly[0][1] = [50, 50, 50];
  const shards = {
    de: [state, districts[0]], di: districts, se: [districts[1]], st: [state, farDistricts[0]],
    qu: [quiet], te: [quiet], "99": [state, districts[0]], "98": [quiet, farDistricts[0]], "10": [districts[1]],
    sh: [farDistricts[1]], "44": [farDistricts[1]],
  };
  const search = {};
  for (const [prefix, places] of Object.entries(shards)) {
    const parts = prefix === "99" ? places.map(place => [place]) : [places];
    search[prefix] = parts.map((part, i) => {
      const path = `areas/search/${prefix}-${i + 1}.json`;
      files[path] = { places: part };
      return path;
    });
  }
  files["areas/index.json"] = {
    schema_version: 1, as_of: cutoff, timezone: "Asia/Kolkata", current_season: 2025, archive_starts_at: "2024-02-01T00:00:00Z",
    season_series_start: "2025-11-01", season_series_end_exclusive: "2026-04-15",
    bin_columns: ["map_detections", "all_land_detections", "viirs_map_detections"],
    india: "areas/india/summary.json", states,
    state_summary_template: "areas/state/{lgd}/summary.json",
    district_summary_template: "areas/district/{lgd}/summary.json",
    district_registry_template: "areas/state/{lgd}/districts.json", search, seasons, rights: "rights.json",
  };
  for (const [path, value] of Object.entries(files)) {
    const target = join(maps, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(value));
  }
}
