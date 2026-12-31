import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

export const testCounter = { url: "https://counter.example.test/api/send", website: "00000000-0000-4000-8000-000000000001" };
const noteKey = "fimra-last-visit";
const mapReady = "[data-stage][data-ready]";

async function open(browser, sizes, options = {}) {
  const page = await browser.newPage({ viewport: sizes.desktop, reducedMotion: "reduce",
    permissions: ["geolocation"], geolocation: { longitude: 78.5, latitude: 22.6 } });
  const sent = [], errors = [];
  const requests = new EventEmitter();
  await page.context().route(testCounter.url, async route => {
    const request = route.request();
    assert.equal(request.method(), "POST", "The counter does not need an OPTIONS request");
    assert.equal(request.headers()["content-type"], "text/plain");
    assert.equal(request.headers().referer, undefined);
    assert.equal(request.headers().cookie, undefined);
    const body = JSON.parse(request.postData());
    sent.push(body);
    requests.emit("post", body);
    await route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, json: {} });
  });
  await page.addInitScript(({ optOut, background, metrics }) => {
    Object.defineProperty(navigator, "webdriver", { value: false });
    if (optOut) {
      Object.defineProperty(navigator, optOut, { value: optOut === "doNotTrack" ? "1" : true });
      localStorage.setItem("fimra-last-visit", "2026-04-13 new");
    }
    if (background) Object.defineProperty(document, "hidden", { value: true, configurable: true });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copiedText = text; } } });
    if (metrics) {
      window.PerformanceObserver = class {
        static supportedEntryTypes = Object.keys(metrics);
        observe({ type }) { this.entries = metrics[type]; }
        takeRecords() { return this.entries.splice(0); }
        disconnect() {}
      };
      performance.getEntriesByType = type => type === "navigation" ? [{ responseStart: 22.4 }] : [];
    }
  }, options);
  if (!options.metrics) await page.clock.setFixedTime(new Date(fixtureTime));
  page.on("pageerror", ({ name, message }) => {
    // WebKit reports each map picture that is still loading when the test leaves a page. Requests to the counter still fail.
    const interrupted = /^(Fetch API cannot|Cannot) load (https?|blob)$/.test(name) && message.endsWith("due to access control checks.");
    if (!interrupted || message.startsWith("/" + new URL(testCounter.url).hostname)) errors.push(`${name}: ${message}`);
  });

  async function expect(matches, run, description) {
    const posted = async () => {
      for await (const [body] of on(requests, "post", { signal: AbortSignal.timeout(10_000) })) {
        if (matches(body)) return body.payload;
      }
    };
    const [payload] = await Promise.all([posted(), run()]).catch(cause => {
      throw new Error(`Waiting for ${description} at ${page.url()} (${browser.browserType().name()})`, { cause });
    });
    return payload;
  }
  const visit = path => expect(body => body.type === "event" && !body.payload.name, () => page.goto(path), "page view");
  const action = (name, run) => expect(body => body.payload.name === name, run, name);
  return { page, sent, errors, visit, action, expect };
}

async function showHidden(page) {
  await page.evaluate(() => {
    for (const value of [true, false, true]) {
      Object.defineProperty(document, "hidden", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
}

export async function checkVisits({ browser, url, sizes, pictureServices }) {
  const { page, visit, action, sent, errors } = await open(browser, sizes);
  const hostname = new URL(url).hostname;
  const mapTitle = "India forest fire map: satellite hotspots today | Open FIMRA";
  const button = name => page.getByRole("button", { name, exact: true });
  try {
    await page.addInitScript(() => {
      if (location.pathname === "/" && location.search.includes("utm_source")) {
        localStorage.setItem("fimra-map", "?window=7d&utm_source=old#place=999");
      }
    });
    await pictureServices(page, { nasa: ["2026-04-13"], microsoft: [], esri: 20250821 }, url);
    const first = await visit(url + "?utm_source=guide&utm_medium=web&utm_content=x&utm_campaign=private%40email.test");
    assert.equal(first.url, "/?utm_source=guide&utm_medium=web");
    assert.equal(first.title, mapTitle);
    assert.equal(first.tag, "new");
    assert.equal(first.hostname, hostname);
    assert.equal(first.website, testCounter.website);
    await page.locator(mapReady).waitFor();
    await page.getByRole("heading", { name: "Demo State", exact: true }).waitFor();
    assert.equal(new URL(page.url()).search, "?window=7d");
    assert.equal(new URL(page.url()).hash, "#place=999");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), noteKey), "2026-04-14 new");
    assert.equal(sent.filter(body => body.payload.name).length, 0);

    await page.locator("[data-filters-button]").click();
    await action("Link shared", () => button("Copy link").click());
    assert.equal(await page.evaluate(() => window.copiedText), url + "?window=7d#place=999");
    await page.locator("[data-filters-done]").click();

    await action("Place saved", () => page.locator("[data-save]").click());
    await page.locator("[data-save]").click();

    await visit(url + "?tv=1");
    await page.getByRole("group", { name: "TV view", exact: true }).waitFor();
    await button("Exit TV view").click();

    await visit(url + "?view=78.65,23.525,10&background=satellite");
    await page.locator("[data-satellite]").waitFor();
    await page.getByRole("radio", { name: "Map" }).press("Space");
    await action("Latest picture on", () => page.getByRole("radio", { name: "Latest" }).press("Space"));
    await action("Detailed picture on", () => page.getByRole("radio", { name: "Detailed" }).press("Space"));
    await page.getByRole("radio", { name: "Map" }).press("Space");
    await action("TV view opened", () => button("TV view").click());
    await button("Exit TV view").click();

    await visit(url + "?near=1");
    await page.locator("[data-near-words]").filter({ hasText: "You are in " }).waitFor();
    await button("Near me").click();
    await page.locator("[data-near-button]:enabled").waitFor();
    await action("Fire opened", () => page.locator("[data-near-rows] button").first().click());
    await page.locator("[data-one-fire], [data-group-view]:visible").first().waitFor();

    const fire = url + "?fire=" + dossierIds.large;
    await visit(fire);
    await page.locator("[data-fire-board] [data-headline]").waitFor();
    await action("Link shared", () => page.locator("[data-fire-share]").click());
    await page.locator("[data-position] summary").click();
    await button("Copy position").click();
    await page.locator("[data-fire-details] > summary").click();
    await page.getByText("Download", { exact: true }).click();
    const file = page.getByRole("link", { name: "Fire data (JSON)" });
    await page.route("https://files.example.test/fire.json", route => route.fulfill({
      headers: { "access-control-allow-origin": "*" }, json: { synthetic: true },
    }));
    await file.evaluate(anchor => { anchor.href = "https://files.example.test/fire.json"; });
    await Promise.all([page.waitForEvent("download"), action("File downloaded", () => file.click())]);

    await visit(url + "data/");
    const snapshot = page.getByRole("link", { name: "Last 24 hours (GeoJSON)" });
    await Promise.all([page.waitForEvent("download"), action("File downloaded", () => snapshot.click())]);
    await page.locator("[data-copy-gis]").click();

    await visit(url + "fires/#season");
    await page.locator("[data-copy-feed]").click();
    const fireLink = page.locator(`[data-fire-rows] tbody a[href*="${dossierIds.large}"]`);
    await fireLink.waitFor();
    await action("Fire opened", () => fireLink.click());
    await page.locator("[data-fire-board] [data-panel-title]").waitFor();
    await button("Search place or fire ID").click();
    await page.getByRole("combobox", { name: "Place name or fire ID" }).fill(dossierIds.large);
    await action("Search used", () => page.getByRole("option", { name: new RegExp(dossierIds.large) }).click());
    await page.waitForURL(address => address.searchParams.get("fire") === dossierIds.large);
    await page.waitForLoadState("networkidle");

    assert.deepEqual(sent.flatMap(({ payload }) => payload.name ?? []).sort(), [
      "Detailed picture on", "File downloaded", "File downloaded", "Fire opened", "Fire opened", "Fire opened",
      "Latest picture on", "Link shared", "Link shared", "Near me used", "Place saved", "Search used", "TV view opened",
    ].sort());
    for (const { type, payload } of sent) {
      assert.equal(payload.website, testCounter.website);
      assert.equal(payload.hostname, hostname);
      assert.equal(payload.tag, "new");
      assert.doesNotMatch(JSON.stringify(payload), /demo.state|demo.district|9999|IN-\d|private|2026-04-14/i);
      assert.equal("id" in payload || "data" in payload, false);
      if (payload.name || type === "performance") {
        assert.doesNotMatch(payload.url, /[?#]|places\/./);
        assert.equal(payload.title, undefined);
      }
      else if (payload.url.startsWith("/?") || payload.url === "/") assert.equal(payload.title, mapTitle);
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.context().close();
  }

  {
    const { page, visit, action, sent, errors } = await open(browser, sizes);
    try {
      const { url: counted } = await visit(url + "places/demo-state-999/");
      assert.equal(counted, "/places/demo-state-999/", "The visit itself names the page");
      const save = page.locator("[data-place-board] [data-save]");
      await save.click();
      await page.waitForFunction(() => localStorage.getItem("fimra-my-places")?.includes("999"));
      await page.getByRole("button", { name: "Search place or fire ID", exact: true }).click();
      await page.getByRole("combobox", { name: "Place name or fire ID" }).fill(dossierIds.large);
      await action("Search used", () => page.getByRole("option", { name: new RegExp(dossierIds.large) }).click());
      await page.waitForURL(address => address.searchParams.get("fire") === dossierIds.large);
      const others = sent.filter(({ type, payload }) => payload.name || type === "performance");
      assert.ok(!others.some(({ payload }) => payload.name === "Place saved"), "A saved place is not counted next to its page");
      assert.doesNotMatch(JSON.stringify(others), /demo.state|999/i, "Actions and speed do not name the place");
      assert.deepEqual(errors, []);
    } finally { await page.context().close(); }
  }

  for (const optOut of ["doNotTrack", "globalPrivacyControl"]) {
    const { page, sent, errors } = await open(browser, sizes, { optOut });
    try {
      await page.goto(url + "?near=1&utm_source=guide");
      await page.locator("[data-near-words]").filter({ hasText: "You are in " }).waitFor();
      await showHidden(page);
      await page.waitForLoadState("networkidle");
      assert.equal(new URL(page.url()).searchParams.get("utm_source"), null);
      assert.equal(await page.evaluate(key => localStorage.getItem(key), noteKey), null);
      assert.deepEqual(sent, []);
      assert.deepEqual(errors, []);
    } finally { await page.context().close(); }
  }

  // Supply buffered entries so paint and interactions are predictable in headless Chromium and WebKit.
  const metrics = {
    paint: [{ name: "first-contentful-paint", startTime: 145.8 }],
    "largest-contentful-paint": [{ startTime: 215.9 }],
    event: [{ duration: 600, interactionId: 0, startTime: 220 }, { duration: 88, interactionId: 1, startTime: 240 }],
    "layout-shift": [{ value: 0.125, startTime: 250 }, { value: 0.125, startTime: 450 },
      { value: 0.2, startTime: 1450 }, { value: 0.9, startTime: 1550, hadRecentInput: true }],
  };
  for (const options of [{ metrics }, { metrics, background: true }, { metrics: { ...metrics, paint: [], "largest-contentful-paint": [] } }]) {
    const { page, visit, expect, sent } = await open(browser, sizes, options);
    try {
      const { language, screen } = await visit(url + "data/?utm_source=guide");
      if (options.background || !options.metrics.paint.length) {
        await showHidden(page);
        await page.waitForLoadState("networkidle");
        assert.equal(sent.filter(body => body.type === "performance").length, 0);
      } else {
        const speed = await expect(body => body.type === "performance", () => showHidden(page), "page speed");
        assert.deepEqual(speed, { website: testCounter.website, hostname, url: "/data/", language, screen,
          tag: "new", ttfb: 22, fcp: 146, lcp: 216, inp: 88, cls: 0.25 });
        assert.equal(sent.filter(body => body.type === "performance").length, 1);
      }
    } finally { await page.context().close(); }
  }
  console.log(`${browser.browserType().name()}: visit counter, map restoration, actions, performance and opt-out passed`);
}
