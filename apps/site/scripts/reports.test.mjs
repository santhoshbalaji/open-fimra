import assert from "node:assert/strict";
import test from "node:test";
import { plusDays } from "../src/lib/timestamps.ts";
import { weeklyReports, weekLabel } from "../src/lib/portal/weekly-reports.ts";
import { placeSummary } from "../src/look/place-summary.ts";

const series = (start, length, count) => Array.from({ length }, (_, i) => [plusDays(start, i), count]);

test("reports require seven published days of an ended Monday to Sunday week in India", () => {
  const days = series("2026-11-01", 64, 3);
  const states = [{ name: "Demo State", path: "demo-999", days }];
  const before = weeklyReports("2026-12-27T18:29:59Z", days, states, []);
  const after = weeklyReports("2026-12-27T18:30:00Z", days, states, []);
  assert.equal(before[0].week, "2026-w51");
  assert.equal(after[0].week, "2026-w52");
  assert.equal(after[0].published, "2026-12-28");
  assert.equal(after[0].asOf, "2026-12-27T18:30:00Z");
  assert.deepEqual(after[0].previous, { count: 21, days: 7 });
  assert.equal(after.at(-1).start, "2026-11-02");
  assert.deepEqual(after.at(-1).previous, { count: 3, days: 1 });
  assert.equal(weekLabel(after[0]), "21 to 27 December 2026");
  assert.equal(weeklyReports("2026-11-02T00:00:00Z", days.slice(0, 7), states, []).length, 0);
});

test("ISO week IDs and reader dates handle weeks crossing years and months", () => {
  const reports = weeklyReports("2027-01-12T00:00:00Z", series("2026-12-28", 15, 0), [], []);
  assert.deepEqual(reports.map(report => report.week), ["2027-w01", "2026-w53"]);
  assert.equal(weekLabel(reports[1]), "28 December 2026 to 3 January 2027");
  assert.equal(weekLabel({ start: "2026-11-30", end: "2026-12-06" }), "30 November to 6 December 2026");
  assert.equal(reports[1].previous, undefined);
});

test("weekly totals equal the days and states and include only the ten highest districts", () => {
  const start = "2026-11-02";
  const asOf = "2026-11-09T12:00:00Z";
  const place = (i, count) => ({ path: `mock-${i}`, name: `Mock ${i}`, days: series(start, 8, count) });
  const india = series(start, 8, 22);
  const states = [place(1, 10), place(2, 12), place(3, 0)];
  const [report] = weeklyReports(asOf, india, states, Array.from({ length: 12 }, (_, i) => place(i, i)));
  assert.equal(report.total, 154);
  assert.equal(report.total, report.days.reduce((sum, [, count]) => sum + count, 0));
  assert.equal(report.total, report.states.reduce((sum, { count }) => sum + count, 0));
  assert.deepEqual(report.states.map(({ count }) => count), [84, 70, 0]);
  assert.deepEqual(report.districts.map(({ count }) => count), [77, 70, 63, 56, 49, 42, 35, 28, 21, 14]);

  const [withUnassigned] = weeklyReports(asOf, india, [place(1, 20)], []);
  assert.equal(withUnassigned.unassigned, 14);
  assert.equal(withUnassigned.states[0].count + withUnassigned.unassigned, withUnassigned.total);
  assert.throws(() => weeklyReports(asOf, india, [place(1, 23)], []), /exceed India/);
});

test("place summaries spell out the 24-hour cutoff in India time and format both counts", () => {
  assert.equal(placeSummary("Demo State", "2026-12-29T19:00:00Z", 1, 1023),
    "Satellites saw 1 hotspot in forest or tree cover in Demo State in the 24 hours to 30 Dec 2026, 00:30 IST, and 1,023 since 1 November.");
  assert.match(placeSummary("Demo District", "2026-12-29T19:00:00Z", 0, 0), /saw 0 hotspots.*and 0 since 1 November\.$/);
});
