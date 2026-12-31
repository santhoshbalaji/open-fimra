import assert from "node:assert/strict";
import { test } from "node:test";
import { addHistory, nearbyBounds, nearbyHistory, nearbyPoint, pointAddress, roundedPoint } from "../src/lib/fire-map/nearby-history.ts";
import { boxNames } from "../src/lib/fire-map/months.ts";

test("Nearby links use latitude first and the same rounded point as the ring", () => {
  const point = roundedPoint([78.415, 22.456]);
  assert.deepEqual(point, [78.42, 22.46]);
  assert.equal(pointAddress(point), "22.46,78.42");
  assert.deepEqual(nearbyPoint(pointAddress(point)), point);
  for (const invalid of ["22.456,78.42", "78.42,22.46", "22.46,78.42,1", "Infinity,78.42", "22.46,22.46"]) {
    assert.equal(nearbyPoint(invalid), undefined);
  }
});

test("The grid reads at most four squares and uses only covered months and cell centres", () => {
  assert.deepEqual(boxNames(nearbyBounds([78, 22])), ["77_21", "77_22", "78_21", "78_22"]);
  const counts = new Map([["2025-03", 0], ["2025-04", 0]]);
  addHistory(counts, { schema_version: 1, west: 78, south: 22, columns: 200, rows: 200,
    months: ["2025-03", "2025-05"], cells: [[90 * 200 + 82, 0, 7, 1, 900], [50, 0, 800]] },
  "78_22", [78.41, 22.45]);
  assert.deepEqual([...counts], [["2025-03", 7], ["2025-04", 0]]);
});

test("A running month joins the live day without double counting and can identify this fire", async () => {
  const starts = "2026-03-31T18:30:00Z", until = "2026-04-14T09:00:00Z";
  const at = [78.41, 22.45], fire = "demo";
  const files = {
    history: { schema_version: 1, months: ["2026-03"], tiles: {} },
    months: { schema_version: 1, months: [{ month: "2026-04", file: "april", until }] },
    april: { starts_at: starts, boxes: "boxes" },
    boxes: { "78_22": "points" },
    points: { west: 78, south: 22, steps: 100, x: [41], y: [45], minutes: [0], satellites: ["NOAA-20"], satellite: [0] },
  };
  const point = (id, observed_at) => ({ geometry: { coordinates: at }, properties: { observed_at, hotspot_id: id } });
  const version = {
    snapshot: { seen_before: "history", months: "months", map_as_of: "2026-04-14T10:00:00Z" },
    object: key => ({ read: async () => files[key] }),
    dayPoints: async () => [point("early", until), point("mine", "2026-04-14T09:15:00Z")],
    fireGroups: async () => [{ event: fire, members: ["mine"] }],
  };
  const result = await nearbyHistory(version, at, fire);
  assert.deepEqual([...result.counts], [["2026-03", 0], ["2026-04", 2]]);
  assert.equal(result.includesFire, true);
  assert.equal(result.complete, false);
});
