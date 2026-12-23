import assert from "node:assert/strict";
import test from "node:test";
import { hospitalTiles, nearestHospitals } from "../src/look/hospitals.ts";
import { mapsAppHref, middleOf, positionText } from "../src/look/position.ts";
import { busyMonths, compareSeasons, directions, peakLabel } from "../src/look/numbers.ts";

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

test("a state is busiest in the months near its highest count", () => {
  assert.deepEqual(busyMonths([[1, 2, 3, 40], [0, 2, 3, 30]]), [false, false, false, true]);
  assert.deepEqual(busyMonths([[10, 60, 100], [10, 60, 100]]), [false, true, true], "60% is enough");
  assert.deepEqual(busyMonths([[50, 0, 0], [0, 40, 0]]), [true, true, false], "Seasons are added together");
  assert.equal(busyMonths([[20, 0, 0], [0, 29, 0]]), null, "Too few to say");
});

test("the position is inside the largest shape", () => {
  const square = (x, y, size) => [[[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]]];
  assert.deepEqual(middleOf([square(0, 0, 1), square(10, 20, 4)]), [12, 22]);
  // The centre of a U is outside it.
  const u = [[[0, 0], [9, 0], [9, 9], [6, 9], [6, 3], [2, 3], [2, 9], [0, 9], [0, 0]]];
  assert.deepEqual(middleOf([u]), [7.5, 4.5]);
  // A hole is outside too.
  assert.deepEqual(middleOf([[...square(0, 0, 10), ...square(1, 1, 7)]]), [9, 5]);
  assert.equal(middleOf([]), null);
  assert.equal(positionText([92.594391, 27.315561]), "27.3156, 92.5944");
});

test("each device opens its own maps app", () => {
  assert.equal(mapsAppHref([77.5, 12.25], "Linux; Android 16"), "geo:12.2500,77.5000?q=12.2500,77.5000");
  assert.equal(mapsAppHref([77.5, 12.25], "iPhone"), "https://maps.apple.com/?ll=12.2500,77.5000&q=12.2500,77.5000");
  assert.equal(new URL(mapsAppHref([77.5, 12.25], "Windows NT 10.0")).searchParams.get("query"), "12.2500,77.5000");
});

test("the three nearest hospitals come first, and far ones stay out", () => {
  const list = [[78, 22.4], [78, 21.9], [78.1, 22], [77.95, 22], [78, 22.6]].map((at, i) => ({ name: `Demo ${i}`, kind: "Hospital", at }));
  assert.deepEqual(nearestHospitals([78, 22], list).map(({ name, km, direction }) => [name, Math.round(km), direction]),
    [["Demo 3", 5, "west"], ["Demo 2", 10, "east"], ["Demo 1", 11, "south"]]);
  assert.deepEqual(nearestHospitals([78, 22], [list[4]]), []);
});

test("a fire near the edge of a tile also reads the next one", () => {
  assert.deepEqual(hospitalTiles([78, 22], 4), ["20-76"]);
  assert.deepEqual(hospitalTiles([79.9, 23.9], 4), ["20-76", "20-80", "24-76", "24-80"]);
});
