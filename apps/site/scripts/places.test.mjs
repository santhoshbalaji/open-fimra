import assert from "node:assert/strict";
import test from "node:test";
import { commonNames } from "../src/lib/portal/district-names.ts";
import { commonlyCalled, matchesName } from "../src/lib/portal/names.ts";
import { isPlaceKey, isPlaceList, placeByCode, placeKey } from "../src/lib/portal/place-key.ts";
import { seenIn, weekDays } from "../src/look/map/day.ts";
import { seenAgain, seenSince } from "../src/look/seen-again.ts";

const hour = 3_600_000, cutoff = Date.parse("2026-04-14T10:00:00Z");
const ago = hours => new Date(cutoff - hours * hour).toISOString();
const [day, week, season] = ["24h", "7d", "season"].map(key => ({ key }));

test("a district keeps its state when both have the same kind of code", async () => {
  const states = [{ name: "Demo State", lgd_code: "999" }, { name: "Quiet Territory", lgd_code: "98" }];
  const district = { name: "Still District", lgd_code: "98" };
  const areas = {
    index: { states },
    districts: async state => state.lgd_code === "999" ? [district, { name: "Demo District", lgd_code: "9999" }] : [],
    shard: async prefix => prefix === "98" ? [states[1], { ...district, state_lgd_code: "999" }] : [{ name: "Demo District", lgd_code: "9999", state_lgd_code: "999" }],
  };
  assert.equal((await placeByCode(areas, "98")).name, "Quiet Territory");
  const found = await placeByCode(areas, "999-98");
  assert.equal(found.name, "Still District");
  assert.equal(found.state_name, "Demo State");
  assert.equal(placeKey(found), "999-98");
  assert.equal(placeKey(await placeByCode(areas, "9999")), "999-9999", "An older link has the code of the district alone");
  assert.equal(await placeByCode(areas, "98-9999"), undefined, "The district is not in that state");
  for (const key of ["98", "999-98"]) assert.ok(isPlaceKey(key));
  for (const key of ["", "0", "999-", "-98", "999-98-1", "top", 98, null]) assert.ok(!isPlaceKey(key), String(key));
  assert.ok(isPlaceList("98,999-98") && !isPlaceList("98,") && !isPlaceList(Array(21).fill("98").join()));
});

test("search does not depend on case, spaces or hyphens", () => {
  for (const typed of ["north demo-hills", "NORTH DEMO HILLS", "northdemohills", "North  Demo", "demohills", "demo hills", "hills", "nor"]) {
    assert.ok(matchesName(typed, "NORTH DEMO HILLS"), typed);
    assert.ok(matchesName(typed, "North Demo-Hills"), typed);
  }
  for (const typed of ["", " ", "emo", "south demo", "hills north x"]) assert.ok(!matchesName(typed, "North Demo Hills"), typed);
  assert.ok(matchesName("44", "Demo District", "449") && !matchesName("49", "Demo District", "449"));
});

test("a common name finds the district that has another official name", () => {
  const codes = typed => commonlyCalled(typed).map(([code]) => code);
  for (const [typed, code] of [["Angul", "344"], ["Keonjhar", "361"], ["sundargarh", "373"], ["Cuttack", "350"], ["KUTCH", "449"]]) {
    assert.deepEqual(codes(typed), [code], typed);
  }
  assert.deepEqual(codes("ku"), [], "Two letters fit too many names");
});

test("the common names are clean", () => {
  const seen = new Map();
  for (const [code, names] of Object.entries(commonNames)) {
    assert.match(code, /^[1-9]\d*$/);
    assert.ok(names.length, code);
    for (const name of names) {
      const plain = name.toLowerCase().replace(/[^a-z]/g, "");
      assert.ok(!seen.has(plain), `${name} names ${seen.get(plain)} and ${code}`);
      seen.set(plain, code);
    }
  }
});

test("a filter for one day reads that day, with the rules of the publisher", () => {
  const point = (hotspot_id, satellite, hours, frp_mw) => ({ properties: { hotspot_id, satellite, observed_at: ago(hours), frp_mw } });
  const groupOf = new Map([["1", { id: "a" }], ["2", { id: "a" }], ["3", { id: "a" }], ["4", { id: "b" }]]);
  const seen = seenIn([point("1", "N20", 2, 9.96), point("2", "N20", 2, 3), point("3", "S3A", 5, null), point("4", "N21", 1, null), point("9", "N21", 1, 50)], groupOf);
  assert.deepEqual(seen.get("a"), { passes: 2, satellites: ["NOAA-20", "Sentinel-3A"], frp_mw_max: 10 });
  assert.deepEqual(seen.get("b"), { passes: 1, satellites: ["NOAA-21"] });
  assert.equal(seen.size, 2, "A hotspot without a group is left out");
});

test("a filter for one day counts one satellite pass once, on old and new data", () => {
  const point = (hotspot_id, satellite, clock) => ({ properties: { hotspot_id, satellite, observed_at: `2026-04-14T${clock}Z`, frp_mw: 1 } });
  const groupOf = new Map(["1", "2", "3", "4"].map(id => [id, { id: "a" }]));
  const passes = (...points) => seenIn(points, groupOf).get("a").passes;
  // Old data can hold both records of one hotspot, 3 minutes apart across a quarter-hour line. New data keeps one.
  const first = point("1", "N20", "07:43:00"), copy = point("2", "N20", "07:46:00");
  assert.equal(passes(first, copy), 1);
  assert.equal(passes(copy, first), 1, "In any order");
  assert.equal(passes(first), 1);
  assert.equal(passes(first, copy, point("3", "N21", "07:45:00")), 2, "Another satellite is another pass");
  assert.equal(passes(first, point("4", "N20", "07:54:00")), 2, "More than ten minutes is another pass");
});

test("the week has every hour of its seven days", () => {
  const points = Array.from({ length: 168 }, (_, i) => ({ properties: { observed_at: ago(i + .5) } }));
  const days = weekDays(points, cutoff);
  assert.equal(days.length, 8);
  assert.equal(days.reduce((sum, { points: found }) => sum + found.length, 0), 168);
  assert.equal(days[0].day, "2026-04-07");
  assert.equal(days[0].from, "15:30", "The first day starts at the hour of the cutoff");
  assert.deepEqual(days.slice(1).map(({ from }) => from), Array(7).fill(undefined));
  const whole = weekDays([], Date.parse("2026-04-13T18:30:00Z"));
  assert.deepEqual([whole.length, whole[0].day, whole[0].from, whole.at(-1).day], [7, "2026-04-07", undefined, "2026-04-13"], "A cutoff at midnight in India");
});

test("a fire is seen more than once in any of its marks", () => {
  const mark = (id, event, hours, extra) => ({ id, event, first: ago(hours), last: ago(hours), passes: 1, hotspots: 2, satellites: ["NOAA-20"], state_lgd_code: "9", ...extra });
  const groups = [
    mark("1", "one pass", 1), mark("2", "two passes", 3, { passes: 2, district_lgd_code: "98" }),
    mark("3", "two marks", 30), mark("4", "two marks", 60), mark("5", "one pass in two marks", 5), mark("6", "one pass in two marks", 5),
    // 04:00 and 03:57, on both sides of a quarter-hour line.
    mark("10", "one pass over the line", 6), mark("11", "one pass over the line", 6.05),
    mark("7", "steady", 1, { steady: true, passes: 9 }), mark("8", undefined, 1, { passes: 5 }), mark("9", "listed", 40, { large: false }),
  ];
  const listed = [{ id: "listed", tier: "large", last_seen: ago(40) }, { id: "only listed", tier: "tracked", last_seen: ago(2), state_lgd_code: 9, viirs_count: 3 },
    { id: "older", tier: "tracked", last_seen: ago(200) }];
  const fires = seenAgain(groups, listed);
  const names = time => seenSince(fires, cutoff, time).map(({ id }) => id);
  assert.deepEqual(names(day), ["only listed", "two passes"]);
  assert.deepEqual(names(week), ["only listed", "two passes", "two marks", "listed"]);
  assert.deepEqual(names(season), names(week), "The marks reach back seven days");
  assert.equal(fires.find(({ id }) => id === "two marks").hotspots, 4);
  assert.equal(fires.find(({ id }) => id === "listed").large, true);
  assert.equal(fires.find(({ id }) => id === "only listed").state, "9");
});
