import assert from "node:assert/strict";
import test from "node:test";
import { compareSeasons, directions, peakLabel } from "../src/look/numbers.ts";

test("a chart ends at a round number above its largest count", () => {
  assert.deepEqual(peakLabel(0), { top: 1, label: "1" });
  assert.deepEqual(peakLabel(240), { top: 250, label: "250" });
  assert.deepEqual(peakLabel(1000), { top: 1000, label: "1,000" });
  assert.deepEqual(peakLabel(34_100), { top: 40_000, label: "40,000" });
  assert.deepEqual(peakLabel(275_000), { top: 300_000, label: "3 lakh" });
  for (let count = 1; count < 5000; count += 7) assert.ok(peakLabel(count).top >= count);
});

test("small seasons give both counts in place of a percentage", () => {
  assert.equal(compareSeasons(11, 14).change, null);
  assert.equal(compareSeasons(48, 1516).change, null);
  assert.equal(compareSeasons(987, 1277).change, -23);
  assert.equal(compareSeasons(301, 282).change, 7);
  assert.equal(compareSeasons(500, 501).change, 0);
});

test("a range of bearings is said in words", () => {
  assert.equal(directions(0, 0), "north");
  assert.equal(directions(350, 10), "north");
  assert.equal(directions(27, 24), "north-east");
  assert.equal(directions(348, 73), "north to north-east");
  assert.equal(directions(125, 147), "south-east to west");
  assert.equal(directions(10, 340), "all directions");
});
