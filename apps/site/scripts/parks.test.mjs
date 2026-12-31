import assert from "node:assert/strict";
import test from "node:test";
import { openParks, parkArchive, parkCounts, parkSeasonWords } from "../src/lib/fire-map/parks.ts";
import { archiveSeasonYear, seasonMonths } from "../src/lib/fire-map/archive-seasons.ts";
import { parkSaveKey, savedParkSlug } from "../src/lib/portal/place-key.ts";

const index = { current_season: 2026, columns: ["near_10km", "other_land_estimate", "inside"],
  month_coverage: { "2024-02": null, "2025-11": null, "2026-03": null, "2026-12": "2026-12-31T10:00:00Z" } };
const park = { last_24h: [0, null, 0], last_7d: [3, 8, 2], season_to_date: [5, 1, 0],
  months: { "2026-03": [3, 4, 2], "2026-06": [1, 1, 1] }, seasons: { 2025: [12, 11, 10] } };

test("a park reads both counts in published order and preserves zero and unavailable values", () => {
  assert.deepEqual(parkCounts(index, park, "24h"), [0, 0, null]);
  assert.deepEqual(parkCounts(index, park, "7d"), [2, 3, 8]);
  assert.deepEqual(parkCounts(index, park, "season"), [0, 5, 1]);
  assert.deepEqual(parkCounts(index, park, "2025-26"), [10, 12, 11]);
  assert.deepEqual(parkCounts(index, park, "2026-03"), [2, 3, 4]);
  assert.deepEqual(parkCounts(index, park, "2026-06"), [null, null, null]);
  assert.deepEqual(parkCounts(index, undefined, "24h"), [null, null, null]);
});

test("archive seasons span November to June and label months that are missing", () => {
  assert.equal(archiveSeasonYear("2025-26"), 2025);
  assert.equal(archiveSeasonYear("2025-03"), undefined);
  assert.equal(archiveSeasonYear("2025-28"), undefined);
  const archive = parkArchive(index);
  assert.deepEqual(archive.seasons.map(({ key, months }) => [key, months]), [
    ["2025-26", ["2025-11", "2026-03"]], ["2023-24", ["2024-02"]],
  ]);
  assert.equal(archive.months.rows[0].until, index.month_coverage["2026-12"]);
  assert.deepEqual(seasonMonths(2025), ["2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"]);
  assert.match(parkSeasonWords(index, 2026), /so far/);
  assert.match(parkSeasonWords(index, 2025), /months unavailable/);
  assert.match(parkSeasonWords(index, 2023), /part season from February 2024/);
});

test("older snapshots skip the park index and park keys stay distinct from saved state and district codes", async () => {
  assert.equal(await openParks({ snapshot: {} }), null);
  assert.equal(savedParkSlug(parkSaveKey("demo-park")), "demo-park");
  for (const key of ["999", "999-9999", "park:../demo", "park:Demo"]) assert.equal(savedParkSlug(key), undefined);
});
