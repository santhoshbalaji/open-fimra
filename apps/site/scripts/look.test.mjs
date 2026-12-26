import assert from "node:assert/strict";
import test from "node:test";
import { onePerPass } from "../src/lib/dossier/one-pass.ts";
import { hospitalTiles, nearestHospitals } from "../src/look/hospitals.ts";
import { laterPasses, passDays, passStarts, seenBy, spanWords } from "../src/look/passes-time.ts";
import { largeFires, nearPosition, placeFires } from "../src/look/place-fires.ts";
import { archiveTimes } from "../src/lib/timestamps.ts";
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

test("a fire in two districts keeps its whole count in both, and counts as large once", () => {
  const mark = (id, district, last, hotspots, more = {}) => ({ id, event: "A", district_lgd_code: district, lon: 80 + Number(id), lat: 20,
    last: `2026-04-1${last}T08:00:00Z`, hotspots, large: true, ...more });
  const groups = [mark("1", "10", 2, 9), mark("2", "11", 3, 4), mark("3", "10", 1, 1, { event: undefined, large: false }),
    mark("4", "10", 3, 50, { event: "B", steady: true })];
  const inside = code => placeFires(groups, [], group => group.district_lgd_code === code);
  assert.deepEqual(inside("11").map(({ id, hotspots, position }) => [id, hotspots, position]), [["A", 13, [82, 20]]]);
  assert.deepEqual(inside("10").map(({ id, hotspots, large }) => [id, hotspots, large]), [["A", 13, true], ["3", 1, false]], "Steady heat is not a possible fire");
  const byDistrict = since => Object.fromEntries(largeFires(groups, Date.parse(since), group => group.district_lgd_code));
  assert.deepEqual(byDistrict("2026-04-10"), { 11: 1 }, "Where it was last seen");
  assert.deepEqual(byDistrict("2026-04-14"), {});
  assert.equal(nearPosition([80.0784, 20.08]), "20.080° N, 80.078° E");
});

test("an archive day in UTC is also said in Indian time", () => {
  assert.equal(archiveTimes("2026-12-26"), "26 Dec 2026 in UTC. In India this is 05:30 on 26 Dec 2026 to 05:30 on 27 Dec 2026.");
  assert.equal(archiveTimes("2026-02"), "1 Feb 2026 to 28 Feb 2026 in UTC. In India this is 05:30 on 1 Feb 2026 to 05:30 on 1 Mar 2026.");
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

test("two pieces of one satellite pass are one row", () => {
  const row = (date, satellite, more) => ({ date, satellite, count: null, median: null, max: null, ...more });
  const outline = { type: "Polygon", coordinates: [] };
  const rows = onePerPass([
    row("2026-11-07T08:24:00Z", "NOAA-20 VIIRS", { max: 9 }),
    row("2026-11-07T08:23:00Z", "NOAA-20 VIIRS", { max: 4, count: 3, outline }),
    row("2026-11-07T08:22:00Z", "NOAA-21 VIIRS"),
    row("2026-11-07T06:42:00Z", "NOAA-20 VIIRS"),
  ]);
  assert.deepEqual(rows.map(({ date, count, max }) => [date.slice(11, 16), count, max]), [["08:23", 3, 9], ["08:22", null, null], ["06:42", null, null]]);
  assert.equal(rows[0].outline, outline);
  // An older record can have an outline for each piece.
  const square = at => ({ type: "Polygon", coordinates: [[[at, 0], [at + 1, 0], [at, 1], [at, 0]]] });
  const [joined, ...more] = onePerPass([
    row("2026-11-07T08:33:00Z", "NOAA-20 VIIRS", { count: 2, max: 5, median: 4, outline: square(1) }),
    row("2026-11-07T08:23:00Z", "NOAA-20 VIIRS", { count: 3, max: 7, median: 6, outline: square(0) }),
  ]);
  assert.deepEqual([more.length, joined.date, joined.count, joined.max, joined.median], [0, "2026-11-07T08:23:00Z", 5, 7, null]);
  assert.deepEqual(joined.outline, { type: "MultiPolygon", coordinates: [square(1).coordinates, square(0).coordinates] });
});

test("a later pass is never one that saw the fire, and never counts twice", () => {
  const seen = [{ satellite: "NOAA-20 VIIRS", date: "2026-11-07T08:23:00Z" }];
  assert.deepEqual(laterPasses(seen, [["2026-11-07T20:41Z", "NOAA-21"], ["2026-11-07T08:24Z", "NOAA-20"], ["2026-11-07T08:24Z", "NOAA-21"],
    ["2026-11-07T20:42Z", "NOAA-21"]]).map(({ date, satellite }) => [date.slice(11, 16), satellite]), [["08:24", "NOAA-21"], ["20:41", "NOAA-21"]]);
  assert.deepEqual(laterPasses(seen), []);
  // A pass with hotspots beside the fire is never one without a hotspot.
  assert.deepEqual(laterPasses(seen, [["2026-11-08T08:04Z", "NOAA-20"], ["2026-11-07T20:41Z", "NOAA-21"]], [["2026-11-08T08:05Z", "NOAA-20"]]),
    [{ date: "2026-11-07T20:41Z", satellite: "NOAA-21" }, { date: "2026-11-08T08:05Z", satellite: "NOAA-20", beside: true }]);
});

test("hotspots of one satellite within ten minutes are one pass", () => {
  const look = (time, satellite = "NOAA-20") => ({ satellite, date: `2026-11-07T${time}:00Z` });
  assert.deepEqual(passStarts([look("08:24"), look("08:16"), look("08:26", "NOAA-21"), look("08:35"), look("06:42")]).map(date => date.slice(11, 16)),
    ["08:16", "08:16", "08:26", "08:35", "06:42"]);
});

test("the timeline has every day in India, and a long record leaves out its empty days", () => {
  const pass = date => ({ satellite: "NOAA-20 VIIRS", date });
  // 20:00 UTC is already the next day in India.
  const days = passDays([pass("2026-11-07T20:00:00Z"), pass("2026-11-10T08:00:00Z")], [{ satellite: "NOAA-21", date: "2026-11-11T08:00Z" }]);
  assert.deepEqual(days.map(({ name, seen, later }) => [name, seen, later.length]), [["8 Nov", [0], 0], ["9 Nov", [], 0], ["10 Nov", [1], 0], ["11 Nov", [], 1]]);
  assert.deepEqual(passDays([pass("2026-01-01T08:00:00Z"), pass("2026-05-01T08:00:00Z")], []).map(({ name }) => name), ["1 Jan", "1 May"]);
  assert.deepEqual(passDays([pass("2026-01-25T08:00:00Z"), pass("2026-02-03T08:00:00Z")], []).map(({ short }) => short),
    ["25 Jan", "26", "27", "28", "29", "30", "31", "1 Feb", "2", "3"]);
});

test("the timeline names each satellite and who runs it", () => {
  const passes = names => names.map(satellite => ({ satellite }));
  assert.equal(seenBy(passes(["Aqua MODIS", "NOAA-21 VIIRS", "Suomi NPP VIIRS", "NOAA-21 VIIRS"])),
    "By NOAA-21 (2) and Suomi NPP (1), run by NOAA and NASA; and Aqua (1), run by NASA.");
  assert.equal(seenBy(passes(["Newsat X"])), "By Newsat X.");
  assert.deepEqual([.4, 1, 25, 37, 72].map(hours => spanWords(hours * 3_600_000)), ["less than an hour", "1 hour", "25 hours", "2 days", "3 days"]);
});
