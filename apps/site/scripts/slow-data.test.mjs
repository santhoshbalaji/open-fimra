import assert from "node:assert/strict";
import test from "node:test";
import { keepFor, keepPublication, lastAfter, lastPublication, mapIndex, newerThan, newestOrLast } from "../src/lib/fire-map/last-publication.ts";
import { patientFetch, totalLimit, tryLimit, waits } from "../src/lib/fire-map/patience.ts";
import { openPublication } from "../src/lib/fire-map/publication.ts";
import { ago } from "../src/look/cutoff.ts";

const file = "https://data.test/published/o/file.json", pointer = "https://data.test/published/latest.json";
const start = Date.parse("2026-04-14T10:00:00Z");
const hours = count => new Date(start - count * 3_600_000).toISOString();

/** Run with a clock that the test moves, and a data host that answers each request in turn. The last answer repeats. */
function slowHost(name, answers, run) {
  test(name, async context => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
    const kept = new Map(), asked = [];
    let open = 0, most = 0;
    const before = [globalThis.fetch, Object.getOwnPropertyDescriptor(globalThis, "localStorage")];
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: key => kept.get(key) ?? null, setItem: (key, value) => { kept.set(key, value); },
    } });
    globalThis.fetch = async (href, { signal } = {}) => {
      const answer = answers[Math.min(asked.length, answers.length - 1)];
      asked.push([href, Date.now() - start]);
      most = Math.max(most, ++open);
      try {
        if (answer === "hang") await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        if (answer === "lost") throw new TypeError("Failed to fetch");
        if (typeof answer === "number") return new Response("busy", { status: answer });
        return Response.json(answer);
      } finally { open--; }
    };
    /** Move the clock in steps, so that each answer can start the next wait. */
    const pass = async ms => {
      for (let left = ms; left > 0; left -= 250) {
        context.mock.timers.tick(Math.min(250, left));
        for (let i = 0; i < 12; i++) await Promise.resolve();
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    try { await run({ asked, kept, pass, most: () => most }); } finally {
      globalThis.fetch = before[0];
      if (before[1]) Object.defineProperty(globalThis, "localStorage", before[1]); else delete globalThis.localStorage;
    }
  });
}
/** What came of a promise so far. */
function watch(promise) {
  const seen = {};
  promise.then(value => { seen.value = value; }, error => { seen.error = error; });
  return seen;
}

slowHost("a busy host is asked again after short waits", [503, "lost", { ready: true }], async ({ asked, pass, most }) => {
  const seen = watch(patientFetch(file).then(response => response.json()));
  await pass(waits[0] + waits[1] + 500);
  assert.deepEqual(seen.value, { ready: true });
  assert.equal(asked.length, 3);
  assert.equal(most(), 1, "Never two requests at once");
});

slowHost("a host that stays busy gives its last answer after a few tries", [503], async ({ asked, pass }) => {
  const seen = watch(patientFetch(file));
  await pass(waits.reduce((sum, wait) => sum + wait, 0) + 500);
  assert.equal(seen.value.status, 503);
  assert.equal(asked.length, waits.length + 1);
});

slowHost("a request that hangs is ended and made once more", ["hang", { ready: true }], async ({ asked, pass }) => {
  const seen = watch(patientFetch(file).then(response => response.json()));
  await pass(tryLimit - 1_000);
  assert.deepEqual([seen.value, asked.length], [undefined, 1], "A slow answer has 24 seconds without a second request");
  await pass(3_000);
  assert.deepEqual([seen.value, asked.length], [{ ready: true }, 2]);
});

slowHost("a host that never answers has a clear limit", ["hang"], async ({ asked, pass, most }) => {
  const seen = watch(patientFetch(file));
  await pass(totalLimit - 500);
  assert.equal(seen.error, undefined);
  await pass(1_000);
  assert.equal(seen.error.name, "TimeoutError");
  assert.deepEqual([asked.length, most()], [2, 1]);
  await pass(60_000);
  assert.equal(asked.length, 2, "Nothing goes on after the limit");
});

slowHost("a file that is gone is not asked for again", [404], async ({ asked }) => {
  assert.equal((await patientFetch(file)).status, 404);
  assert.equal(asked.length, 1);
});

slowHost("a refused address waits until the host answers it again", [429, { ready: true }], async ({ asked, pass }) => {
  watch(patientFetch(file));
  await pass(10_000);
  assert.equal(asked.length, 1);
  await pass(2_000);
  assert.equal(asked.length, 2);
});

slowHost("readers of the same file share one request", [{ ready: true }], async ({ asked }) => {
  const both = await Promise.all([patientFetch(file), patientFetch(file)]);
  assert.deepEqual(await Promise.all(both.map(response => response.json())), [{ ready: true }, { ready: true }]);
  assert.equal(asked.length, 1);
  await Promise.all([patientFetch(file, { headers: { Range: "bytes=0-7" } }), patientFetch(file)]);
  assert.equal(asked.length, 3, "A part of a file is another request");
});

slowHost("the request from the head of the page is used once, and made again when it fails",
  [{ version: "a", map_as_of: hours(0), generated_at: hours(0) }], async ({ asked, pass }) => {
    globalThis.fimraEarlyPointer = { url: pointer, response: Promise.reject(new TypeError("Failed to fetch")) };
    const seen = watch(openPublication("https://data.test/published/", "https://site.test/").latest());
    await pass(waits[0] + 500);
    assert.equal(seen.value.version, "a");
    assert.equal(asked.length, 1);
    assert.equal(globalThis.fimraEarlyPointer, undefined);
  });

const publication = (version, age) => ({ version, map_as_of: hours(age) });
const later = (ms, value) => new Promise(resolve => { setTimeout(() => resolve(value), ms); });

slowHost("a quick publication is shown and kept", [404], async ({ kept }) => {
  keepPublication("map", pointer, publication("old", 1));
  const { found, newest } = await newestOrLast("map", pointer, async () => ({ pointer: publication("new", 0) }));
  assert.deepEqual([found.pointer.version, newest], ["new", undefined]);
  assert.equal(lastPublication("map", pointer).version, "new");
  assert.equal(lastPublication("place", pointer), undefined, "Another page has other files");
  assert.equal(lastPublication("map", "https://other.test/latest.json"), undefined, "Another host has other files");
  assert.deepEqual([...kept.keys()], ["fimra-last-map"]);
  keepPublication("map", pointer, publication("old", 1));
  assert.equal(lastPublication("map", pointer).version, "new", "An older one does not take its place");
});

slowHost("while the newest is slow, the last one shows its own time", [404], async ({ pass }) => {
  keepPublication("map", pointer, publication("old", 2.5));
  const seen = watch(newestOrLast("map", pointer, async last => last ? { pointer: last } : later(20_000, { pointer: publication("new", 0) })));
  await pass(lastAfter - 250);
  assert.equal(seen.value, undefined, "The newest gets a few seconds");
  await pass(1_000);
  const { found, newest } = seen.value, { map_as_of: asOf } = found.pointer;
  assert.equal(found.pointer.version, "old");
  assert.equal(ago(asOf, Date.now()), "2 hours ago");
  const newer = watch(newerThan(asOf)), came = watch(newest);
  assert.equal(newerThan(hours(0)), undefined);
  await pass(20_000);
  assert.deepEqual([newer.value, came.value.pointer.version], [true, "new"]);
  assert.equal(lastPublication("map", pointer).version, "new");
});

slowHost("the page learns when the last publication is still the newest", [404], async ({ pass }) => {
  keepPublication("map", pointer, publication("same", 1));
  const seen = watch(newestOrLast("map", pointer, async last => last ? { pointer: last } : later(9_000, { pointer: publication("same", 1) })));
  await pass(lastAfter + 500);
  const newer = watch(newerThan(hours(1)));
  await pass(9_000);
  assert.equal(seen.value.found.pointer.version, "same");
  assert.equal(newer.value, false);
  assert.equal(newerThan(hours(1)), undefined);
});

slowHost("after a failure the page goes on trying for the newest", [404], async ({ pass }) => {
  keepPublication("map", pointer, publication("old", 1));
  let tries = 0;
  const seen = watch(newestOrLast("map", pointer, async last => {
    if (last) return { pointer: last };
    if (++tries < 3) throw new Error("busy");
    return { pointer: publication("new", 0) };
  }));
  await pass(500);
  assert.equal(seen.value.found.pointer.version, "old", "A failure does not wait");
  const came = watch(seen.value.newest);
  await pass(59_000);
  assert.equal(tries, 1);
  await pass(62_000);
  assert.deepEqual([tries, came.value.pointer.version], [3, "new"]);
});

slowHost("a publication that is too old is never shown", [404], async () => {
  keepPublication("map", pointer, publication("old", keepFor / 3_600_000 + .1));
  await assert.rejects(newestOrLast("map", pointer, async last => {
    if (last) return { pointer: last };
    throw new Error("busy");
  }), /busy/);
});

slowHost("a browser that keeps nothing still gets the newest", [404], async () => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("Blocked"); } });
  const { found } = await newestOrLast("map", pointer, async () => ({ pointer: publication("new", 0) }));
  assert.equal(found.pointer.version, "new");
});

slowHost("the map uses its kept list of pictures when the newest is slow or fails", [404], async ({ pass }) => {
  const files = name => ({ base: name, places: name, canopy: name, labels: name });
  assert.equal((await mapIndex(file, async () => files("first"))).base, "first");
  const slow = watch(mapIndex(file, () => later(5_000, files("second"))));
  await pass(1_250);
  assert.equal(slow.value.base, "first");
  await pass(5_000);
  assert.equal((await mapIndex(file, async () => { throw new Error("busy"); })).base, "second", "The next map gets the newer list");
  const other = "https://other.test/map.json", busy = async () => { throw new Error("busy"); };
  await assert.rejects(mapIndex(other, busy), /busy/);
  // The site build ships a copy for the first visit.
  globalThis.document = { querySelector: () => ({ content: JSON.stringify(files("built")) }) };
  try {
    assert.equal((await mapIndex(file, busy)).base, "second", "The copy in the browser is newer");
    assert.equal((await mapIndex(other, busy)).base, "built");
    assert.equal((await mapIndex(other, async () => files("newest"))).base, "newest");
  } finally { delete globalThis.document; }
});
