import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";
import { testCounter } from "./check-visits.mjs";

export async function checkNearbyHistory({ browser, url, viewport, axe }) {
  const touch = viewport.width < 960;
  const context = await browser.newContext({ viewport, hasTouch: touch, reducedMotion: "reduce" });
  const page = await context.newPage();
  const requests = [], posts = [];
  await page.clock.setFixedTime(fixtureTime);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { value: false });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copiedText = text; } } });
  });
  await page.route(testCounter.url, async route => {
    assert.equal(route.request().headers().referer, undefined);
    posts.push(JSON.parse(route.request().postData()));
    await route.fulfill({ json: {}, headers: { "Access-Control-Allow-Origin": "*" } });
  });
  page.on("request", request => requests.push(request.url()));
  const history = page.locator("[data-seen-before]");
  const ready = () => page.locator("[data-stage][data-ready]").waitFor();
  const settle = () => page.waitForLoadState("networkidle");
  try {
    await page.goto(url);
    await ready();
    await page.locator("[data-summary]:visible").waitFor();
    await settle();
    const { seen_before, fire_groups } = await (await page.request.get(url + "published/latest.json")).json();
    assert.ok(!requests.some(request => request.endsWith(seen_before)), "The home map leaves history unloaded");
    const index = await (await page.request.get(url + "published/" + seen_before)).json();
    await page.route(url + "published/" + index.tiles["78_22"], route => route.fulfill({ status: 404 }), { times: 1 });

    await page.goto(url + "?view=78.41,22.45,10");
    await ready();
    await settle();
    const surface = page.locator("[data-canvas] canvas");
    if (touch) await surface.tap();
    else await surface.click();
    const place = page.locator("[data-nearby-place]:visible");
    await place.getByRole("heading", { name: "Place in Synthetic Territory 99", exact: true }).waitFor();
    const address = url + "?at=22.45,78.41";
    await page.waitForURL(address);
    await history.getByText("Couldn’t load past seasons within 5 km.", { exact: true }).waitFor();
    await history.getByRole("button", { name: "Try again", exact: true }).click();
    await history.getByRole("button", { name: /2024–25.*21/ }).waitFor();
    await page.locator(".nearby-ring-label").waitFor();
    assert.ok(Number(await place.locator("[data-nearby-count]").innerText()) >= 2);
    assert.ok(!await history.getByText("100", { exact: true }).count());
    await history.getByRole("button", { name: /2023–24.*5/ }).press("Enter");
    await history.getByRole("heading", { name: "Months in 2023–24" }).waitFor();
    await axe(page, "5 km hotspot history", "[data-nearby-place]");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (touch) {
      await page.setViewportSize({ width: 320, height: 700 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.setViewportSize(viewport);
    }

    const actions = () => posts.filter(({ payload }) => payload.name).length;
    const beforeShare = actions();
    await place.getByRole("button", { name: "Share", exact: true }).click();
    await place.getByText("Address copied.", { exact: true }).waitFor();
    await settle();
    assert.equal(actions(), beforeShare, "Sharing a nearby point adds no counted action");
    assert.equal(await page.evaluate(() => window.copiedText), address);
    await page.locator("[data-filters-button]").click();
    const shared = page.waitForRequest(request => request.url() === testCounter.url && request.postData()?.includes("Link shared"));
    await page.getByRole("button", { name: "Copy link", exact: true }).click();
    await shared;
    await page.locator("[data-filters-done]").click();
    // The history of a point in the address starts with the map's files, not after them.
    const early = page.waitForRequest(request => request.url().endsWith(seen_before));
    early.catch(() => { /* The held file reports it. */ });
    await page.route(url + "published/" + fire_groups, async route => {
      await early;
      await route.continue();
    }, { times: 1 });
    await page.reload();
    await place.getByRole("heading", { name: "Place in Synthetic Territory 99" }).waitFor();
    await page.locator(".nearby-ring-label").waitFor();
    await place.getByRole("button", { name: "Synthetic Territory 99", exact: true }).click();
    await page.waitForURL("**/#place=99");
    await page.goBack();
    await page.waitForURL(address);
    await place.getByRole("heading", { name: "Place in Synthetic Territory 99" }).waitFor();
    await page.goForward();
    await page.waitForURL("**/#place=99");
    assert.ok(posts.some(({ payload }) => payload.url === "/" && payload.name === "Link shared"));
    assert.doesNotMatch(JSON.stringify(posts), /22\.45|78\.41|at=|Place in Synthetic Territory 99/);

    requests.length = 0;
    await page.goto(url + "?fire=" + dossierIds.large);
    await page.locator("[data-fire-history]:visible").waitFor();
    await settle();
    assert.ok(!requests.some(request => request.endsWith(seen_before)), "A closed fire section leaves history unloaded");
    await page.locator("[data-fire-history] summary").click();
    await history.getByRole("button", { name: /2024–25.*21/ }).waitFor();
    await page.locator(".nearby-ring-label").waitFor();
    await page.locator("[data-fire-history] summary").click();
    await page.locator(".nearby-ring-label").waitFor({ state: "hidden" });
    console.log(`${browser.browserType().name()}: nearby place, address, privacy and fire history passed`);
  } catch (cause) {
    const shown = await page.locator("main").innerText({ timeout: 2_000 }).catch(() => "");
    throw new Error(`${browser.browserType().name()}: nearby history at ${page.url()}\n${shown.slice(-1400)}`, { cause });
  } finally { await context.close(); }
}
