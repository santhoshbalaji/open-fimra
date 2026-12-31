import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cellToLatLng, latLngToCell } from "h3-js";
import { boxNames, isMonth, monthDays, monthName, openMonths, readDots } from "../src/lib/fire-map/months.ts";
import { pastSeasons, seasonCounts, seasonCoverageNote } from "../src/lib/fire-map/archive-seasons.ts";
import { onePerPass } from "../src/lib/dossier/one-pass.ts";
import { countDays, countPlaces, inFirePlace, inWindow, liveFires, matches, monthFires } from "../src/look/fire-list.ts";
import { otherLand } from "../src/look/map/cells.ts";
import { hospitalTiles, nearestHospitals } from "../src/look/hospitals.ts";
import { dotInk, dotSize, drawDots, kmBetween, readNear } from "../src/look/map/dots.ts";
import { nearbyFires, spotsAt } from "../src/look/nearby.ts";
import { newestPasses } from "../src/look/newest.ts";
import { dayCounts, dayRange, laterPasses, passDays, passStarts, seenBy, seenOver, seenWords, spanWords } from "../src/look/passes-time.ts";
import { nearPosition, placeFires } from "../src/look/place-fires.ts";
import { archiveTimes } from "../src/lib/timestamps.ts";
import { mapsAppHref, middleOf, positionText } from "../src/look/position.ts";
import { monthFixture } from "./month-fixture.mjs";
import { writeObject } from "./object-fixture.mjs";
import { busyMonths, compareSeasons, directions, peakLabel } from "../src/look/numbers.ts";
import { formatRate, hotspotRate } from "../src/look/state-rates.ts";

test("past seasons group published November to June months, starting in February 2024", async () => {
  const rows = ["2023-11", "2024-02", "2024-07", "2024-11", "2025-01", "2025-04", "2026-01"].map(month => ({ month, until: null }));
  rows.push({ month: "2025-06", until: "2025-06-15" });
  const [last, first] = pastSeasons(rows, 2025);
  assert.deepEqual([last.key, first.key], ["2024-25", "2023-24"]);
  assert.deepEqual(last.months, ["2024-11", "2025-01", "2025-04"]);
  assert.deepEqual(first.months, ["2024-02"]);
  assert.equal(first.label, "2023–24, from Feb 2024");
  assert.match(first.span, /part season/);
  assert.match(seasonCoverageNote(last), /5 months are missing/);

  const files = {
    "2024-11": { hotspots: 13, states: [["999", 10], ["998", 0], ["997", 1]], no_state: [2] },
    "2025-01": { hotspots: 4, states: [["999", 4], ["998", 0]], no_state: [0] },
    "2025-04": { hotspots: 6, states: [["999", 5], ["998", 0]], no_state: [1] },
  };
  const { busiest, ...counts } = await seasonCounts(last, async key => files[key]);
  assert.deepEqual(counts, { hotspots: 23, known: 20, states: new Map([["999", 19], ["998", 0]]), unknown: 3 });
  assert.deepEqual([busiest(), busiest("999"), busiest("998")], ["2024-11", "2024-11", "2025-04"]);
  await assert.rejects(seasonCounts(last, async () => { throw new Error("File missing"); }), /File missing/);
});

test("state hotspot rates use the full area and keep unavailable values distinct from zero", () => {
  assert.equal(hotspotRate(50, 999.9), null);
  assert.equal(hotspotRate(50, undefined), null);
  assert.equal(hotspotRate(null, 1000), null);
  assert.equal(formatRate(hotspotRate(0, 1000)), "0");
  assert.equal(formatRate(hotspotRate(8, 1875)), "4.3");
  assert.equal(formatRate(hotspotRate(9, 1000)), "9.0");
  assert.equal(formatRate(hotspotRate(1234567, 1000)), "12,34,567");
});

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

test("a fire in two districts keeps its whole hotspot count in both", () => {
  const mark = (id, district, last, hotspots, more = {}) => ({ id, event: "A", district_lgd_code: district, lon: 80 + Number(id), lat: 20,
    last: `2026-04-1${last}T08:00:00Z`, hotspots, large: true, ...more });
  const groups = [mark("1", "10", 2, 9), mark("2", "11", 3, 4), mark("3", "10", 1, 1, { event: undefined, large: false }),
    mark("4", "10", 3, 50, { event: "B", steady: true })];
  const inside = code => placeFires(groups, [], group => group.district_lgd_code === code);
  assert.deepEqual(inside("11").map(({ id, hotspots, position }) => [id, hotspots, position]), [["A", 13, [82, 20]]]);
  assert.deepEqual(inside("10").map(({ id, hotspots, large }) => [id, hotspots, large]), [["A", 13, true], ["3", 1, false]], "Steady heat is not a possible fire");
  assert.equal(nearPosition([80.0784, 20.08]), "20.080° N, 80.078° E");
});

test("large fires count by directory ID, last sighting and district", () => {
  const state = { name: "Demo State", lgd_code: "99" };
  const district = { name: "Demo District", lgd_code: "11", state_lgd_code: "99" };
  const row = (id, last_seen, tier = "large") => ({ id, last_seen, tier, first_seen: "2025-10-30T08:00:00Z",
    state_name: state.name, district_name: district.name, location: [80, 20], viirs_count: 3 });
  const fires = liveFires([
    row("A", "2025-11-10T08:00:00Z"), row("B", "2025-11-10T08:00:00Z"),
    row("C", "2025-11-01T00:10:00+05:30"), row("D", "2025-10-31T23:59:00+05:30"),
    row("E", "2025-11-10T08:00:00Z", "tracked"), row("F", "2025-11-10T09:00:01Z"),
  ], [state]).filter(fire => fire.large);
  const directory = { cutoff: Date.parse("2025-11-10T09:00:00Z"), fires };
  const ids = (key, days) => inWindow(directory, { key, days }).filter(fire => inFirePlace(fire, district)).map(fire => fire.id);
  assert.deepEqual(ids("24h", 1), ["A", "B"], "Two fires share a location and both count");
  assert.deepEqual(ids("7d", 7), ["A", "B"]);
  assert.deepEqual(ids("season", Infinity), ["A", "B", "C"], "The season starts at midnight in India and counts by last sighting");
  assert.ok(fires.every(fire => !inFirePlace(fire, { ...district, state_lgd_code: "100" })));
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
});

test("the timeline names each satellite and who runs it", () => {
  const passes = names => names.map(satellite => ({ satellite }));
  assert.equal(seenBy(passes(["Aqua MODIS", "NOAA-21 VIIRS", "Suomi NPP VIIRS", "NOAA-21 VIIRS"])),
    "By NOAA-21 (2) and Suomi NPP (1), run by NOAA and NASA; and Aqua (1), run by NASA.");
  assert.equal(seenBy(passes(["Newsat X"])), "By Newsat X.");
  assert.deepEqual([.4, 1, 25, 37, 72].map(hours => spanWords(hours * 3_600_000)), ["less than an hour", "1 hour", "25 hours", "2 days", "3 days"]);
  const first = "2026-12-22T08:00:00Z", over = minutes => seenOver(first, new Date(Date.parse(first) + minutes * 60_000).toISOString());
  assert.deepEqual([0, 10, 11, 59, 60, 35 * 60, 36 * 60, 72 * 60].map(over), ["Seen once", "Seen once", "Seen within an hour", "Seen within an hour",
    "Seen over 1 hour", "Seen over 35 hours", "Seen over 2 days", "Seen over 3 days"], "One satellite pass is one time");
  assert.equal(seenWords({ first, last: first }, "3 hours ago"), "Seen once, 3 hours ago");
  assert.equal(seenWords({ first, last: "2026-12-24T08:00:00Z" }, "3 hours ago"), "Seen over 2 days, last 3 hours ago");
});

// A made-up fire, last seen on 24 December at 01:53 in India. Times are UTC.
const seenLast = "2026-12-23T20:23:00Z", cutoff = "2026-12-26T03:30:00Z";
const viirs = (date, satellite = "NOAA-20", count = 2) => ({ date, satellite: `${satellite} VIIRS`, count, median: null, max: null });
const newestOf = (coverage, { passes = [viirs(seenLast)], key = "firePass.notSeen.other", meteosat, last = seenLast, as_of = cutoff } = {}) =>
  newestPasses({ last_seen: last, status: { key, count: 0 }, dossier: { version: 1, history: [], credits: [], coverage, meteosat } }, passes, as_of);
const night = [["2026-12-25T18:46:00Z", "NOAA-21"], ["2026-12-25T19:43:00Z", "NOAA-20"], ["2026-12-25T20:26:00Z", "NOAA-21"]];
const listed = (rows, more) => ({ cloud: "unknown", delivered_no_detection: rows.length, missed_or_not_delivered: 0, not_seen_passes: rows, ...more });

test("the headline counts only the final run of passes without heat here or nearby", () => {
  const result = newestOf(listed([["2026-12-24T07:36:00Z", "NOAA-20"], ...night], { beside_passes: [["2026-12-25T07:18:00Z", "NOAA-20"]] }));
  assert.equal(result.headline, "Last 3 passes saw no hotspot");
  assert.equal(result.detail, "Overnight on 26 Dec · 00:16, 01:13 and 01:56 IST");
  assert.deepEqual([result.nearby, result.here], ["2026-12-25T07:18:00Z", seenLast], "Both last times stay apart");
  assert.equal(result.sky, "Cloud cover is unknown.");
  const one = newestOf(listed(night.slice(2)));
  assert.deepEqual([one.headline, one.detail, one.nearby], ["The last pass saw no hotspot", "26 Dec, 01:56 IST", undefined]);
});

test("the times of the last passes are never called a night when they are not", () => {
  const detail = rows => newestOf(listed(rows)).detail;
  assert.equal(detail([["2026-12-25T06:20:00Z", "NOAA-21"], ["2026-12-25T07:18:00Z", "NOAA-20"]]), "25 Dec · 11:50 and 12:48 IST");
  assert.equal(detail([["2026-12-25T20:26:00Z", "NOAA-21"], ["2026-12-26T00:30:00Z", "NOAA-20"]]), "26 Dec · 01:56 and 06:00 IST");
  assert.equal(detail([["2026-12-25T07:18:00Z", "NOAA-20"], ...night]), "25 Dec, 12:48 to 26 Dec, 01:56 IST");
});

test("an empty pass at the minute of the last heat does not follow it", () => {
  const tie = newestOf(listed([["2026-12-25T20:26:00Z", "NOAA-21"]], { beside_passes: [["2026-12-25T20:26:00Z", "NOAA-20"]] }));
  assert.equal(tie.headline, "Heat seen nearby on 26 Dec, 01:56");
  assert.equal(tie.detail, "It may be a different fire. No later result yet.");
  // One pass in both lists had heat nearby.
  const both = newestOf(listed(night, { beside_passes: [night[2]] }));
  assert.equal(both.headline, "Heat seen nearby on 26 Dec, 01:56");
});

test("no later pass is never a claim about the last pass", () => {
  for (const coverage of [undefined, listed([]), { cloud: "unknown" }]) {
    const recent = newestOf(coverage, { key: "fireEvent.seenLastPass", as_of: "2026-12-24T01:00:00Z" });
    assert.deepEqual([recent.headline, recent.detail, recent.sky], ["Heat seen here on 24 Dec, 01:53", "No later result yet.", ""]);
    const old = newestOf(coverage, { key: "fireEvent.seenLastPass", last: "2025-03-08T06:38:00Z", passes: [viirs("2025-03-08T06:38:00Z")] });
    assert.deepEqual([old.headline, old.detail], ["Last seen 8 Mar 2025", "Later pass details are unavailable. Check the map for newer heat."]);
  }
});

test("follow-up ends after seven days", () => {
  const old = as_of => newestOf(listed(night), { as_of });
  assert.equal(old("2026-12-30T20:23:00Z").ended, false);
  const { ended, headline, detail } = old("2026-12-30T20:24:00Z");
  assert.deepEqual([ended, headline], [true, "Last seen 24 Dec 2026"]);
  assert.equal(detail, "Follow-up ended after seven days. 3 later passes saw no hotspot, the newest on 26 Dec, 01:56 IST. Check the map for newer heat.");
});

test("missing data is said, and first when it is the latest", () => {
  const missing = { missed_or_not_delivered: 2 };
  const latest = newestOf(listed(night, missing), { key: "firePass.noData.other" });
  assert.deepEqual([latest.headline, latest.detail], ["No data from the latest pass", "Data missing for 2 passes. Newest result: no hotspot on 26 Dec, 01:56 IST."]);
  const alone = newestOf(listed([], { missed_or_not_delivered: 1 }), { key: "firePass.noData.one" });
  assert.equal(alone.detail, "Data missing for 1 pass. Newest result: heat seen here on 24 Dec, 01:53 IST.");
  // The record has no time for the missing passes, so they could lie between the others.
  const between = newestOf(listed(night, missing));
  assert.equal(between.headline, "3 later passes saw no hotspot");
  assert.equal(between.detail, "Since 24 Dec, 01:53 IST. The newest was on 26 Dec, 01:56. Data missing for 2 passes.");
  const beside = newestOf(listed(night, { ...missing, beside_passes: [["2026-12-25T21:23:00Z", "NOAA-20"]] }));
  assert.equal(beside.detail, "It may be a different fire. No later result yet. Data missing for 2 passes.");
});

test("a list that is cut off or absent gives a total, never a last few", () => {
  const cut = newestOf({ ...listed(night), delivered_no_detection: 70 });
  assert.deepEqual([cut.headline, cut.complete], ["70 later passes saw no hotspot", false]);
  assert.equal(cut.detail, "Since 24 Dec, 01:53 IST. The newest was on 26 Dec, 01:56.");
  const absent = newestOf({ cloud: "unknown", delivered_no_detection: 1 });
  assert.deepEqual([absent.headline, absent.detail], ["1 later pass saw no hotspot", "Since 24 Dec, 01:53 IST."]);
});

test("cloud is a total for all later passes, and a coarse satellite is named", () => {
  const { sky } = newestOf(listed(night, { sky_counts: { clear: 1, cloudy: 2, unknown: 0 } }));
  assert.equal(sky, "Cloud may have hidden heat on 2 passes. 1 pass had a clear view.");
  const aqua = { ...viirs("2026-12-25T19:50:00Z", ""), satellite: "Aqua MODIS", count: null };
  const later = newestOf(listed(night), { passes: [aqua, viirs(seenLast)] });
  assert.deepEqual([later.headline, later.here, later.coarse.satellite], ["The last pass saw no hotspot", seenLast, "Aqua"]);
  const scan = newestOf(listed(night), { meteosat: { last_detected_at: "2026-12-26T02:00:00Z" } });
  assert.equal(scan.headline, "Heat seen here on 26 Dec, 07:30");
  assert.match(scan.detail, /^By Meteosat-9, which has larger pixels\. No later result yet\.$/);
});

test("the table counts later passes from the day of the last sighting on", () => {
  const passes = [viirs("2026-12-22T07:16:00Z"), viirs("2026-12-23T18:39:00Z", "NOAA-20", 6), viirs(seenLast, "NOAA-20", 8),
    { ...viirs("2026-12-22T08:00:00Z"), satellite: "Aqua MODIS", count: null }];
  const later = laterPasses(passes, night, [["2026-12-24T06:39:00Z", "NOAA-21"]]);
  const rows = known => passDays(passes, later).map(day => Object.values(dayCounts(day, passes, seenLast, known)));
  assert.deepEqual(rows(true), [[1, null, null, 2], [0, null, null, 0], [2, 1, 0, 14], [0, 0, 0, 0], [0, 0, 3, 0]]);
  assert.deepEqual(rows(false)[2], [2, null, null, 14], "Without later passes there is nothing to count");
  assert.equal(dayCounts(passDays([{ ...passes[0], count: null }], [])[0], [{ ...passes[0], count: null }], seenLast, true).hotspots, null);
  const range = (...dates) => dayRange(...dates).replace(/\s/g, " ");
  assert.deepEqual([range("2026-12-22T07:16:00Z", seenLast), range(seenLast, seenLast)], ["22–24 Dec", "24 Dec"]);
});

test("nearby fires are the others on the same marks, and their hotspots stay theirs", async () => {
  const mark = (id, members, at = [78.4, 22.4]) => ({ id, members, lon: at[0], lat: at[1], event: undefined });
  const owners = { 1: "ours", 2: "ours", 3: "second", 4: "second", 5: "third", 6: "far", 7: "far" };
  const times = { 1: "2026-12-23T20:23:01Z", 3: "2026-12-25T07:17:43Z", 4: "2026-12-24T06:38:00Z", 5: "2026-12-24T19:03:00Z", 8: "2026-12-25T07:17:43Z" };
  const version = {
    // Hotspot 8 has no public fire. The last mark is close, but holds nothing of this fire.
    fireGroups: async () => [mark("1", ["1", "3", "4", "8"]), mark("2", ["2", "5"]), mark("3", ["6"]), mark("4", ["7"], [90, 25])],
    hotspotEvent: async id => owners[id],
    weekPoints: async () => Object.entries(times).map(([hotspot_id, observed_at], i) =>
      ({ geometry: { type: "Point", coordinates: [[78.4, 78.41, 78.42, 78.43, 78.44][i], 22.4] }, properties: { hotspot_id, observed_at, district: "Example" } })),
  };
  const found = await nearbyFires(version, "ours", [78.41, 22.41]);
  assert.deepEqual(found.fires.map(({ event, hotspots, last }) => [event, hotspots, last]),
    [["second", 2, times[3]], ["third", 1, times[5]]], "Newest first, without this fire");
  assert.deepEqual(spotsAt(found, "2026-12-25T07:18:00Z"), [[78.41, 22.4]], "Only hotspots of another public fire on that pass");
  assert.deepEqual(await nearbyFires(version, "gone", [78.41, 22.41]), { fires: [], spots: [], outlines: [] }, "A mark that rolled away leaves nothing");
});

test("a past month keeps its days and hotspots in Indian time", async () => {
  const root = await mkdtemp(join(tmpdir(), "months-"));
  try {
    const index = await monthFixture(root, writeObject);
    const version = files => ({ snapshot: { months: index }, object: (path, name) => {
      assert.equal(path.slice(path.lastIndexOf("/") + 66), name.split("/").at(-1), "The file has the name that the page asks for");
      return { href: `https://data.test/${path}`, read: async () => { files.push(name); return JSON.parse(await readFile(join(root, path), "utf8")); } };
    } });
    const read = [], months = await openMonths(version(read));
    assert.deepEqual(months.rows.map(row => row.month), ["2026-04", "2026-03", "2025-11", "2024-02"], "The newest month is first");
    assert.equal(await openMonths({ snapshot: {} }), null, "An older publication has no months");

    const march = await months.numbers("2026-03");
    assert.deepEqual([march.hotspots, march.otherLand, march.largeFires, march.days.length], [40, 12, 11, 31]);
    assert.equal(march.days.reduce((sum, count) => sum + count, 0), 40);
    assert.deepEqual([march.days[0], march.days[30]], [2, 2], "00:00 on the first day and 23:59 on the last day belong to the month");
    assert.deepEqual(monthDays({ first_day: march.summary.first_day, days: march.days }).at(-1), ["2026-03-31", 2]);
    assert.ok(!read.includes("state.json") && !read.includes("boxes.json"), "India needs no list of a state");

    const district = await months.numbers("2026-03", { lgd_code: "10000", state_lgd_code: "999" });
    assert.deepEqual([district.hotspots, district.largeFires, district.fires.length], [8, 1, 1]);
    const quiet = await months.numbers("2026-03", { lgd_code: "98" });
    assert.deepEqual([quiet.hotspots, quiet.fires, quiet.days.length], [0, [], 31], "A state without heat has a zero for each day");

    const fires = await months.fires("2026-03");
    assert.equal(new Set(fires.map(fire => fire.id)).size, 11, "Each fire is in one list only");
    assert.deepEqual(fires.slice(0, 2).map(fire => fire.hotspots), [21, 15], "The biggest first");
    assert.equal(fires.filter(fire => !fire.state).length, 1, "One fire lies in no state");
    assert.ok(fires.every(fire => fire.month === "2026-03"), "A link to a fire without a page names its month");

    // A busy month of India gives only its biggest fires, with the counts of all of them.
    const biggest = { fires: [["a", "999", "10000", "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 40, 78, 22, 12]] };
    const busy = await openMonths({ snapshot: { months: index }, object: (path, name) => ({ read: async () => name === "biggest.json" ? biggest
      : name === "month.json" ? { ...await version(read).object(path, name).read(), biggest: "biggest" } : version(read).object(path, name).read() }) });
    const of = (state, find = "") => monthFires(busy, "2026-03", { state: state && { name: state, lgd_code: state }, find });
    const india = await of();
    assert.deepEqual([india.fires.map(fire => fire.most), india.whole.large_fires], [[12], 11]);
    assert.deepEqual([(await of("999")).fires.length, (await of("999")).whole], [10, undefined], "A state has all its fires");
    assert.deepEqual([(await of(undefined, "IN-")).fires.length, (await of(undefined, "IN-")).whole], [11, undefined], "A search for one fire reads them all");
    assert.ok(fires.some(fire => fire.first < "2026-03" && fire.last > "2026-03"), "A fire that crosses the border is in the month of its last heat");
    assert.deepEqual((await months.fires("2026-04")).map(fire => fire.first.slice(0, 7)), ["2026-03"]);

    const near = await readNear(months, "2026-03", [78.9, 21.4], .5);
    assert.deepEqual(near.map(seen => new Date(seen.time).toISOString()), ["2026-03-31T18:29:00.000Z", "2026-02-28T18:30:00.000Z"]);
    assert.deepEqual(await readNear(months, "2026-03", [70, 10], 5), [], "No heat, no file");
    assert.equal((await months.box("2025-11", "78_22")).time[0], Date.parse("2025-11-01T00:00:00+05:30"));

    const leap = await months.numbers("2024-02");
    assert.deepEqual([leap.summary.last_day, leap.days.length, leap.hotspots], ["2024-02-29", 29, 0]);
    await assert.rejects(months.numbers("2023-03"));
    assert.deepEqual(["2024-02", "2024-13", "24h", null].map(isMonth), [true, false, false, false]);
    assert.equal(monthName("2024-02"), "February 2024");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the dots of a month lie where the heat was", () => {
  const frame = { zoom: 5, left: 100, top: 200, width: 3, height: 2 };
  const picture = new Uint8Array(3 * 2 * 4);
  picture[4 * 4] = 255;
  picture[0] = picture[2 * 4] = 1; // Safari's black
  const dots = readDots(picture, frame);
  assert.deepEqual([[...dots.x], [...dots.y]], [[101], [201]]);
  const drawn = [];
  const ctx = { fillRect: (...box) => drawn.push(box), beginPath() {}, arc: (x, y, radius) => drawn.push([x, y, radius]), fill() {} };
  drawDots(ctx, dots, { zoom: 5, left: 0, top: 0, width: 512, height: 512 }, { colour: "red", places: 20_000 });
  drawDots(ctx, dots, { zoom: 7, left: 0, top: 0, width: 2048, height: 2048 }, { colour: "red", places: 20_000 });
  assert.equal(drawn.length, 2);
  for (const [i, step] of [1, 4].entries()) {
    const [x, y, size] = drawn[i], middle = i ? [x, y] : [x + size / 2, y + size / 2];
    assert.ok(middle[0] >= 101 * step && middle[0] <= 102 * step && middle[1] >= 201 * step && middle[1] <= 202 * step);
  }
  drawDots(ctx, dots, { zoom: 5, left: 300, top: 0, width: 512, height: 512 }, { colour: "red", places: 20_000 });
  assert.equal(drawn.length, 2, "A dot outside the view is left out");
  assert.deepEqual(boxNames([78.2, 21.9, 79.1, 22.1]), ["78_21", "78_22", "79_21", "79_22"]);
  assert.ok(Math.abs(kmBetween([78, 22], [78, 23]) - 111.2) < .01 && dotSize(3) < dotSize(9) && dotSize(20) === dotSize(12));
});

test("a quiet month or a young season has dots that are easy to see, and a busy month keeps fine dots", () => {
  for (const zoom of [4, 5, 6, 7]) {
    const quiet = dotInk(zoom, 350), season = dotInk(zoom, 5_000), many = dotInk(zoom, 50_000);
    assert.deepEqual(quiet, season);
    assert.ok(season.radius >= 1.5 && season.alpha >= .9, `zoom ${zoom}`);
    assert.deepEqual(many, { radius: dotSize(zoom), alpha: zoom < 5.5 ? .45 : .8 });
    assert.ok(dotInk(zoom, 12_000).radius < season.radius && dotInk(zoom, 12_000).radius > many.radius);
  }
});

test("the live list and the files of a month go through the same filters", () => {
  const state = { name: "DEMO STATE", lgd_code: "999" }, other = { name: "Sample State", lgd_code: "98" };
  const north = { name: "Demo North", lgd_code: "9999" }, south = { name: "Demo South", lgd_code: "10000" };
  const row = (id, state_name, district_name) => ({ id, tier: "large", state_name, district_name, viirs_count: 9, first_seen: "2026-03-01T00:00:00Z", last_seen: "2026-03-02T00:00:00Z" });
  const live = liveFires([row("IN-2026-A", "Demo State", "Demo north"), row("IN-2026-B", "Demo State", null), row("IN-2026-C", null, null)], [state, other]);
  const month = [{ id: "IN-2026-A", state: "999", district: "9999" }, { id: "IN-2026-B", state: "999" }, { id: "IN-2026-C" }];
  for (const fires of [live, month]) {
    const left = filters => fires.filter(fire => matches(fire, { find: "", ...filters })).map(fire => fire.id.at(-1)).join("");
    assert.equal(left({}), "ABC");
    assert.equal(left({ state }), "AB");
    assert.equal(left({ state, district: north }), "A");
    assert.equal(left({ state, district: south }), "");
    assert.equal(left({ find: "2026-C" }), "C");
    assert.deepEqual(countPlaces(fires, [other, state]).map(({ count }) => count), [2, 0]);
    assert.deepEqual(countPlaces(fires, [south, north], state).map(({ count }) => count), [1, 0]);
  }
});

test("a fire counts on its day in India, and days without one stay", () => {
  assert.deepEqual(countDays(["2024-02-28T18:29:00Z", "2024-02-28T18:30:00Z", "2024-02-29T18:30:00Z"], "2024-02-28", "2024-03-02"),
    [["2024-02-28", 1], ["2024-02-29", 1], ["2024-03-01", 1], ["2024-03-02", 0]]);
});

test("areas join the satellites, keep the newest age and leave out tree cover", () => {
  const cell = latLngToCell(22.45, 78.41, 8), other = latLngToCell(23.4, 77.2, 8);
  const file = { resolution: 8, columns: ["h3_cell", "tree_cover_class", "source", "age", "count"], rows: [
    [cell, "outside_tree_cover", "firms", "3d_7d", 6], [cell, "outside_tree_cover", "noaa_nodd", "6h_24h", 2],
    [cell, "in_tree_cover", "firms", "lt_6h", 9], [other, "outside_tree_cover", "cdse", "1d_3d", 1]] };
  const week = otherLand(file, false);
  assert.deepEqual(week.map(({ count, age }) => [count, age]), [[8, 0], [1, 1]]);
  assert.deepEqual(otherLand(file, true).map(({ count, age }) => [count, age]), [[2, 0]]);
  // Longitude first, and the shape closes.
  const { ring } = week[0];
  assert.deepEqual(week.map(({ middle }) => middle), [cellToLatLng(cell), cellToLatLng(other)]);
  assert.deepEqual(ring[0], ring.at(-1));
  assert.ok(ring.every(([lng, lat]) => lng > 60 && lng < 100 && lat > 0 && lat < 40));
  assert.throws(() => otherLand({ ...file, rows: [[cell, "outside_tree_cover", "firms", "soon", 1]] }, false));
});
