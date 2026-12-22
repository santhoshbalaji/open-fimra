import assert from "node:assert/strict";
import test from "node:test";
import { confidenceClass, initialLayers, openPublication, pointerUrl } from "../src/lib/fire-map/publication.ts";
import { forecastDays, outlookExpiry } from "../src/lib/fire-map/outlook.ts";
import { withRetries } from "../src/lib/portal/retry.ts";

const page = "https://site.test/open-fimra/map/";
const cutoff = "2026-04-14T00:15:00Z";
const snapshot = {
  version: "first", generated_at: cutoff, map_as_of: cutoff, manifest: "v/first/manifest.json",
  freshness: "v/first/freshness.json", rights: "v/first/rights.json", points_24h: "v/first/24h.geojson",
  points_7d: "v/first/7d.fgb", h3: { 3: "v/first/r3.json" },
  map_budget: { overview_gzip_bytes: 5000, points_24h_gzip_bytes: 8000, overview_initial: true, points_24h_initial: true },
};

test("uses root-relative and remote publication roots and accepts a legacy full index URL", () => {
  assert.equal(pointerUrl("/published", page).href, "https://site.test/published/latest.json");
  assert.equal(pointerUrl("https://data.test/files/", page).href, "https://data.test/files/latest.json");
  assert.equal(pointerUrl("https://data.test/files/latest.json", page).href, "https://data.test/files/latest.json");
  assert.throws(() => pointerUrl("file:///published", page), /Invalid publication URL/);
});

test("keeps immutable requests in the pinned publication root", async () => {
  const calls = [];
  const source = openPublication("https://data.test/files/", page, async (url, options) => {
    calls.push([url, options.cache]);
    return Response.json(snapshot);
  });
  const version = source.version(await source.latest());
  await source.latest(true);
  assert.deepEqual(calls, [["https://data.test/files/latest.json", "default"], ["https://data.test/files/latest.json", "no-cache"]]);
  assert.equal(version.freshnessUrl, "https://data.test/files/v/first/freshness.json");
  assert.throws(() => version.url("../other.json"));
  assert.throws(() => version.url("https://elsewhere.test/v/first/rights.json"));
  assert.throws(() => version.download("daily/2026-04-14/../../latest.json"));
  assert.throws(() => version.download("daily/2026-04-14/other.txt"));
  assert.equal(version.download("daily/2026-04-14/README.txt"),
    "https://data.test/files/v/first/daily/2026-04-14/README.txt");
  assert.equal(version.download("monthly/2026-04/README.txt"),
    "https://data.test/files/v/first/monthly/2026-04/README.txt");
  assert.equal(version.download("monthly/2026-04/aggregates.parquet"),
    "https://data.test/files/v/first/monthly/2026-04/aggregates.parquet");
});

test("resolves the area alias and pins all area files to the same version", async () => {
  const calls = [];
  const latest = { ...snapshot, areas: "v/first/areas/index.json" };
  const source = openPublication("/published/areas/latest.json", page, async url => {
    calls.push(url);
    return Response.json(url.endsWith("/latest.json") ? latest : { schema_version: 1 });
  });
  const files = await source.version(await source.latest()).areas();
  assert.deepEqual(files.index, { schema_version: 1 });
  await files.read("areas/india/summary.json");
  await assert.rejects(files.href("../second/areas/index.json"), /outside the current version/);
  await assert.rejects(source.version({ ...latest, areas: "v/second/areas/index.json" }).areas(), /outside the current version/);
  assert.deepEqual(calls, [
    "https://site.test/published/areas/latest.json",
    "https://site.test/published/v/first/areas/index.json",
    "https://site.test/published/v/first/areas/india/summary.json",
  ]);
});

test("resolves addressed area groups, recurrence and archive files without fetching the manifest", async () => {
  const object = (name, letter = "a") => `o/${letter.repeat(2)}/${letter.repeat(64)}-${name}`;
  const district = "areas/district/9999/summary.json";
  const national = "areas/india/summary.json";
  const recurrence = "areas/recurrence/district/9999.json";
  const download = "daily/2026-04-14/points.csv";
  const pointer = { ...snapshot, asset_layout: 1, areas: object("index.json"), downloads: object("downloads.json"),
    recurrence: object("index.json", "b"), recurrence_tiles: object("grid.pmtiles") };
  const replies = {
    [pointer.areas]: { objects: { [national]: object("summary.json") }, file_indexes: {
      "district-99": object("district-99.json"), "recurrence-99": object("recurrence-99.json"),
    } },
    [object("district-99.json")]: { [district]: object("summary.json", "b") },
    [object("recurrence-99.json")]: { [recurrence]: object("9999.json") },
    [object("9999.json")]: { years: 2, seasons: 1 },
    [pointer.recurrence]: { schema_version: 1, tiles: "areas/recurrence/grid.pmtiles" },
    [pointer.downloads]: { [download]: { bytes: 200, sha256: "a".repeat(64) } },
  };
  const root = "https://data.test/files/";
  const source = openPublication(root, page, async url => {
    const path = url.slice(root.length);
    assert.ok(Object.hasOwn(replies, path), url);
    return Response.json(replies[path]);
  });
  const version = source.version(pointer);
  const areas = await version.areas();
  assert.equal(await areas.href(national), root + object("summary.json"));
  assert.equal(await areas.href(district), root + object("summary.json", "b"));
  const archive = await version.recurrence();
  assert.equal(archive.tiles, root + object("grid.pmtiles"));
  assert.deepEqual(await archive.district("9999"), { years: 2, seasons: 1 });
  assert.equal(version.download(download, (await version.downloadInventory())[download].sha256), root + object("points.csv"));
  assert.throws(() => version.download(download, "../wrong"));
});

test("retries failed immutable reads and caches successful results by version", async () => {
  let cellRequests = 0;
  const source = openPublication("/published/", page, async () => {
    if (++cellRequests === 1) return new Response("", { status: 404 });
    return Response.json({ columns: ["h3_cell", "tree_cover_class", "source", "age", "count"], rows: [] });
  });
  const version = source.version(snapshot);
  await assert.rejects(version.cells(3), /HTTP 404/);
  assert.deepEqual(await version.cells(3), []);
  assert.deepEqual(await version.cells(3), []);
  assert.equal(cellRequests, 2);
});

test("joins a point to its UTC daily CSV and preserves linked-record data", async () => {
  const records = JSON.stringify([{ id: "41", source: "firms", satellite: "NOAA-20" }]).replaceAll('"', '""');
  const source = openPublication("/published/", page, async url => {
    assert.equal(url, "https://site.test/published/v/first/daily/2026-04-13/points.csv");
    return new Response(`hotspot_id,frp_mw,source_records\r\n41,18.6,"${records}"\r\n`);
  });
  const result = await source.version(snapshot).detail({ hotspot_id: "41", observed_at: "2026-04-13T23:50:00Z" });
  assert.equal(result.record.frp_mw, "18.6");
  assert.equal(result.linked[0].satellite, "NOAA-20");
});

test("rejects unavailable or invalid pointers", async () => {
  await assert.rejects(openPublication("/published/", page, async () => new Response("", { status: 404 })).latest(), /HTTP 404/);
  await assert.rejects(openPublication("/published/", page, async () => Response.json({})).latest(), /Invalid publication pointer/);
});

test("maps confidence and defers data beyond the actual initial byte limit", () => {
  assert.deepEqual(["h", "N", "low", "85", "62", "9", undefined].map(confidenceClass),
    ["high", "nominal", "low", "high", "nominal", "low", "low"]);
  assert.deepEqual(initialLayers(snapshot), { overview: true, points: true });
  assert.deepEqual(initialLayers({ ...snapshot, map_budget: { ...snapshot.map_budget, points_24h_gzip_bytes: 85_000 } }),
    { overview: true, points: false });
  assert.deepEqual(initialLayers({ ...snapshot, map_budget: { ...snapshot.map_budget, overview_initial: false } }),
    { overview: false, points: false });
});

test("outlook drops elapsed IST dates and expires with the model run", () => {
  const days = ["2026-04-13", "2026-04-14", "2026-04-15"].map(day => ({ valid_at: day + "T00:00:00Z" }));
  const index = { days, expires_at: "2026-04-14T19:00:00Z" };
  const now = Date.parse("2026-04-14T18:00:00Z");
  assert.deepEqual(forecastDays(index, now), days.slice(1));
  assert.equal(outlookExpiry(index, now), 30 * 60_000);
  assert.deepEqual(forecastDays(index, now + 30 * 60_000), days.slice(2));
  assert.deepEqual(forecastDays(index, Date.parse(index.expires_at)), []);
});

test("retries the place registry, then reports the last failure", async () => {
  let calls = 0;
  assert.equal(await withRetries(async () => {
    if (++calls < 3) throw new Error("offline");
    return "places";
  }, [0, 0]), "places");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(withRetries(async () => { throw new Error(`attempt ${++calls}`); }, [0, 0]), /attempt 3/);
});
