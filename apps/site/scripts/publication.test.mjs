import assert from "node:assert/strict";
import test from "node:test";
import { confidenceClass, initialLayers, openPublication, pointerUrl } from "../src/lib/fire-map/publication.ts";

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
  assert.throws(() => files.href("../second/areas/index.json"), /outside the current version/);
  await assert.rejects(source.version({ ...latest, areas: "v/second/areas/index.json" }).areas(), /outside the current version/);
  assert.deepEqual(calls, [
    "https://site.test/published/areas/latest.json",
    "https://site.test/published/v/first/areas/index.json",
    "https://site.test/published/v/first/areas/india/summary.json",
  ]);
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
