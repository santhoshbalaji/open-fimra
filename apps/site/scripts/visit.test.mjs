import assert from "node:assert/strict";
import test from "node:test";
import { visitOf } from "../src/lib/visit.ts";

const page = { website: "demo", hostname: "example.org", url: "/places/", title: "States" };
const reader = { hostname: "example.org", referrer: "", language: "en-IN", screen: { width: 390, height: 844 }, doNotTrack: null };

test("a visit holds the built page and a few facts about the browser", () => {
  assert.deepEqual(visitOf(page, reader), { type: "event", payload: { ...page, language: "en-IN", screen: "390x844" } });
});

test("a referring site is named without its page, and our own pages are left out", () => {
  const from = referrer => visitOf(page, { ...reader, referrer }).payload.referrer;
  assert.equal(from("https://search.example.com/find?q=fire+near+my+home#top"), "https://search.example.com/");
  assert.equal(from("https://example.org/?near=1#place=99-999"), undefined);
  assert.equal(from("android-app://com.example.reader/"), undefined);
  assert.equal(from("not an address"), undefined);
});

test("nothing is counted elsewhere, in automated browsers or against the reader's wish", () => {
  for (const change of [{ hostname: "localhost" }, { webdriver: true }, { doNotTrack: "1" }, { globalPrivacyControl: true }]) {
    assert.equal(visitOf(page, { ...reader, ...change }), undefined);
  }
});
