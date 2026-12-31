import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { pageSpeed, placeless, referringSite, visitTag } from "../src/lib/visit.ts";

const head = readFileSync(new URL("../src/look/Visit.astro", import.meta.url), "utf8")
  .match(/<script is:inline>([\s\S]*?)<\/script>/)[1];

function open({ address = "https://example.org/map/", navigator = {}, window = {}, hidden = false } = {}) {
  const meta = { dataset: { host: "example.org" } }, state = { camera: true }, changes = [], removed = [];
  const location = new URL(address);
  const history = { state, replaceState: (...args) => changes.push(args) };
  const document = { hidden, querySelector: () => meta, addEventListener() {} };
  vm.runInNewContext(head, { document, navigator, window, URL, URLSearchParams, location, history,
    localStorage: { removeItem: key => removed.push(key) } });
  return { meta: meta.dataset, changes, removed, state };
}

test("only permitted labels are captured and all utm keys are stripped with state and hash intact", () => {
  const { meta, changes, state } = open({
    address: "https://example.org/map/?utm_source=youtube&utm_medium=abc_1-2&utm_campaign=someone%40example.org&utm_content=discard&UTM_custom=x&utm_source=again&view=x&view=y#place=123",
  });
  assert.equal(meta.labels, "utm_source=youtube&utm_medium=abc_1-2");
  assert.equal(changes.length, 1);
  assert.equal(changes[0][0], state);
  assert.equal(changes[0][2].href, "https://example.org/map/?view=x&view=y#place=123");
  const atMost40 = open({ address: `https://example.org/?utm_campaign=${"a".repeat(40)}&utm_source=${"b".repeat(41)}&utm_medium=ABC` });
  assert.equal(atMost40.meta.labels, `utm_campaign=${"a".repeat(40)}`);
  assert.equal(atMost40.changes[0][2].search, "");
});

test("the head leaves nothing for the counter on other hosts, in automation and after opt-out", () => {
  const address = "https://example.org/?utm_source=test";
  for (const options of [{ address: "https://other.example/?utm_source=test" }, { navigator: { webdriver: true } },
    { navigator: { doNotTrack: "1" } }, { window: { doNotTrack: "1" } }, { navigator: { msDoNotTrack: "1" } },
    { navigator: { doNotTrack: "yes" } }, { navigator: { globalPrivacyControl: true } }]) {
    const { meta, changes, removed } = open({ address, ...options });
    assert.equal(meta.labels, undefined);
    assert.equal(changes[0][2].search, "", "The address is clean for every reader");
    const optedOut = !options.address && !options.navigator?.webdriver;
    assert.deepEqual(removed, optedOut ? ["fimra-last-visit"] : [], "Opting out also removes an earlier note");
  }
  assert.ok("openedHidden" in open({ hidden: true }).meta);
  assert.deepEqual(open().removed, []);
});

test("the note stays new for the first Indian day and says back from the next Indian midnight", () => {
  let value;
  const storage = { getItem: () => value, setItem: (key, next) => { assert.equal(key, "fimra-last-visit"); value = next; } };
  const at = time => visitTag(storage, new Date(time));
  assert.equal(at("2026-12-31T00:00:00Z"), "new");
  assert.equal(at("2026-12-31T18:29:59.999Z"), "new");
  assert.equal(value, "2026-12-31 new");
  assert.equal(at("2026-12-31T18:30:00Z"), "back");
  assert.equal(at("2027-01-01T18:29:59.999Z"), "back");
  assert.equal(value, "2027-01-01 back");

  for (const bad of ["2024-02-30 new", "2025-10-31 unknown", "2026-12-30 back more", "2999-01-01 back", ""]) {
    value = bad;
    assert.equal(at("2027-01-01T12:00:00Z"), "new", bad);
  }
});

test("blocked reads and writes leave the visit untagged", () => {
  const blocked = () => { throw new Error("blocked"); };
  assert.equal(visitTag({ getItem: blocked, setItem: () => assert.fail("wrote after blocked read") }), undefined);
  assert.equal(visitTag({ getItem: () => "2026-12-31 back", setItem: blocked }), undefined);
});

test("a referring site is named without its page, and our own pages are left out", () => {
  const from = referrer => referringSite(referrer, "example.org");
  assert.equal(from("https://search.example.com/find?q=fire+near+my+home#top"), "https://search.example.com/");
  assert.equal(from("https://example.org/?near=1#place=99-999"), undefined);
  assert.equal(from("android-app://com.example.reader/"), undefined);
  assert.equal(from("not an address"), undefined);
});

test("performance requires paint and bounds the measured metrics", () => {
  assert.equal(pageSpeed({ inp: 12, cls: 0, ttfb: 10 }), undefined);
  assert.equal(pageSpeed({ fcp: NaN, lcp: -1 }), undefined);
  assert.deepEqual(pageSpeed({ fcp: 18.75, inp: 60_001, cls: 99.1234, ttfb: Infinity }), { fcp: 19, inp: 60_000, cls: 99.1234 });
  assert.deepEqual(pageSpeed({ lcp: 60_000, cls: 101 }), { lcp: 60_000, cls: 100 });
  assert.deepEqual(pageSpeed({ fcp: 0, ttfb: 0 }), { fcp: 0, ttfb: 0 });
});

test("an action on a state or district page does not carry the place", () => {
  assert.equal(placeless("/places/demo-state-99/demo-district-999/"), "/places/");
  assert.equal(placeless("/base/places/demo-state-99/"), "/base/places/");
  for (const url of ["/", "/places/", "/data/", "/reports/2026-w52/"]) assert.equal(placeless(url), url);
});

test("actions on park pages use the section address and suppress Place saved", async () => {
  assert.equal(placeless("/base/parks/demo-park/"), "/base/parks/");
  assert.equal(placeless("/base/parks/"), "/base/parks/");
  const calls = [];
  const saved = new Map();
  const url = "/base/parks/demo-park/";
  const meta = {
    content: JSON.stringify({ website: "demo", hostname: "example.org", url, title: "Demo National Park" }),
    dataset: { labels: "", to: "https://example.org/counter" }, hasAttribute: name => name === "data-actions-only",
  };
  const installed = {
    document: { querySelector: () => meta, readyState: "complete", addEventListener() {} },
    localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    screen: { width: 390, height: 844 },
    fetch: async (_, request) => { calls.push(JSON.parse(request.body)); },
  };
  const originals = Object.fromEntries(Object.keys(installed).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(installed)) Object.defineProperty(globalThis, key, { value, configurable: true });
  try {
    const { countAction, isPlacePage } = await import("../src/lib/visit.ts?park-actions");
    assert.equal(isPlacePage(url), true);
    assert.equal(isPlacePage("/base/parks/"), false);
    countAction("Place saved");
    countAction("Search used");
    assert.equal(calls.length, 1);
    assert.equal(saved.size, 0);
    assert.equal(calls[0].payload.name, "Search used");
    assert.equal(calls[0].payload.url, "/base/parks/");
    assert.equal(calls[0].payload.title, undefined);
    assert.doesNotMatch(JSON.stringify(calls), /demo-park|Demo National Park/);
  } finally {
    for (const [key, original] of Object.entries(originals)) {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    }
  }
});
