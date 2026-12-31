import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

/** The interactive map uses the same synthetic publication as the place pages. */
export async function checkMapPanel({ open, url, axe, mapReady }) {
  const { page, errors, close } = await open("", {}, mapReady);
  await page.waitForLoadState("networkidle");
  const tab = name => page.getByRole("tab", { name });
  const part = name => page.locator(`[data-${name}]`);
  const rows = part("rows").locator("li"), count = part("count");
  const time = name => part("times").getByRole("button", { name });
  const requests = [];
  const visits = path => requests.filter(url => url.endsWith(path)).length;
  page.on("request", request => requests.push(request.url()));
  const change = (path, edit) => page.route("**/" + path, async route => {
    const json = await (await route.fetch()).json();
    edit(json);
    await route.fulfill({ json });
  });
  const fail = path => page.route("**/" + path, route => route.fulfill({ status: 503 }));
  const go = async path => {
    // A hash-only navigation keeps the old document and its cached publication.
    await page.goto("about:blank");
    await page.goto(url + path);
    await count.waitFor();
  };

  await page.evaluate(() => localStorage.setItem("fimra-my-places", '["9999"]'));
  await go("");
  await page.waitForLoadState("networkidle");
  assert.equal(await tab("Top districts").getAttribute("aria-selected"), "true");
  assert.match(await rows.first().innerText(), /Demo District\s+Demo State\s+19/);
  assert.equal(await part("days-section").isVisible(), false);
  assert.ok(!requests.some(path => /events\/latest|large\.[^/]+\.js/.test(path)), "The opening Map leaves the fire directory and Large fires module unloaded");
  assert.ok(!requests.some(path => /forecast\/|freshness\.json|hotspots-24h|hotspots-7d|\/seasons\/|\/district\/|\/search\//.test(path)),
    "No points, saved summaries, feed checks, weather or comparison on entry");
  await tab("Top districts").press("ArrowLeft");
  await page.getByRole("tabpanel", { name: "My places" }).getByRole("button", { name: /^Demo District/ }).waitFor();
  assert.equal(await tab("My places").evaluate(button => button === document.activeElement), true);
  await tab("My places").press("Home");
  await tab("Top districts").press("ArrowRight");
  assert.equal(await tab("States").getAttribute("aria-selected"), "true");
  await tab("States").press("Home");
  await rows.first().getByRole("button").press("Enter");
  await part("forecast-short").getByText(/34 °C/).waitFor();
  assert.equal(await count.innerText(), "19");
  assert.match(await part("weather").innerText(), /Near the district centre.*12 km\/h.*NOAA GFS model.*13 Apr 2026, 05:30 IST/s);
  assert.equal(await part("official-line").locator("b").innerText(), "1", "Other districts do not inherit a limited message");
  const bins = part("observation-times").locator("dd");
  await bins.first().waitFor();
  assert.equal(await bins.count(), 3);
  assert.equal(await bins.first().innerText(), "2", "Two hotspots in one minute from one satellite");
  await part("all-times").press("Enter");
  assert.ok(await bins.count() > 3);
  await part("all-times").press("Enter");
  assert.equal(await bins.count(), 3);
  await part("info").press("Enter");
  await part("feeds").getByText(/15:29 IST/).waitFor();
  await axe(page, "Map time and feed checks", "[data-details]");
  await page.keyboard.press("Escape");
  assert.ok(await part("info").evaluate(button => button === document.activeElement));
  await part("coverage").press("Enter");
  await part("feeds").getByText(/15:29 IST/).waitFor();
  await page.keyboard.press("Escape");
  await time("Season").click();
  await part("comparison").getByText("17", { exact: true }).waitFor();
  assert.match(await part("comparison").innerText(), /1 Nov to 5 Nov · 5 complete days.*NOAA-20 and NOAA-21.*2025\s+11.*2024\s+17/s);
  assert.doesNotMatch(await part("comparison").innerText(), /%/);
  assert.ok(await part("daily").locator("[data-days]").isVisible());
  await part("daily").locator("[data-day-numbers]").getByText("See the numbers").press("Enter");
  assert.match(await part("daily").locator("[data-day-numbers]").getByRole("row").nth(1).innerText(), /\d+ so far$/, "The bars are a table too");
  await time("24 hours").click();
  await part("forecast-short").getByText(/34 °C/).waitFor();
  await bins.first().waitFor();
  for (const path of ["hotspots-24h.geojson", "forecast/index.json", "forecast/20-76.json", "freshness.json", "labels.json"]) {
    assert.equal(visits(path), 1, `Reuse ${path}`);
  }

  // Some hosts return a complete file even when the reader asks for a byte range.
  await page.route("**/hotspots-7d.fgb", route => route.fulfill({
    path: new URL("./fixtures/hotspots-7d.fgb", import.meta.url).pathname, status: 200,
  }));
  await time("7 days").click();
  await bins.first().waitFor();
  assert.equal(await count.innerText(), "53");
  assert.equal(visits("hotspots-7d.fgb"), 1, "Use the full response as the weekly index");
  await page.unroute("**/hotspots-7d.fgb");

  await page.evaluate(() => localStorage.removeItem("fimra-map"));
  await change("areas/india/summary.json", data => {
    const top = data.top_districts.last_24h;
    for (let n = 3; n > 0; n--) top.push([{ ...top[0][0], name: "Test " + n, lgd_code: "501" + n }, n]);
  });
  await change("freshness.json", data => { data.feeds[0].status = "failed"; });
  await go("");
  await page.locator(mapReady).waitFor();
  await rows.nth(4).waitFor();
  await page.evaluate(() => document.fonts.ready);
  // The phone shows the start of the ranking beneath the map controls and the mode switch.
  for (const [width, height] of [[1360, 820], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const visible = await rows.evaluateAll(items => {
      const bottom = Math.min(innerHeight, document.querySelector("[data-panel]").getBoundingClientRect().bottom);
      return items.filter(item => item.getBoundingClientRect().bottom <= bottom && item.querySelector("i").offsetWidth > 0).length;
    });
    if (width === 390) {
      const first = await rows.first().boundingBox();
      assert.ok(first.y < height, "The first ranked row starts in view on a phone");
    } else assert.ok(visible >= 5, `Only ${visible} complete rows with bars at ${width}px`);
    for (const button of await part("place-view").locator("button:visible").all()) {
      const box = await button.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, `Small target: ${await button.innerText()}`);
    }
  }
  await part("expand").click();
  assert.equal(await part("expand").getAttribute("aria-pressed"), "true");
  await part("expand").click();
  await part("info").click();
  await part("feeds").getByText(/Delayed/).waitFor();
  await page.keyboard.press("Escape");
  await part("feed-delay").filter({ hasText: /Delayed satellite data/ }).waitFor();
  await page.unroute("**/freshness.json");
  await page.unroute("**/areas/india/summary.json");
  await page.setViewportSize({ width: 1360, height: 820 });

  await go("#place=98");
  assert.equal(await count.innerText(), "0");
  assert.match(await part("summary").innerText(), /This does not rule out fire.*Clouds can hide heat/s);
  assert.match(await part("page").getAttribute("href"), /quiet-territory-98/);
  await part("another").click();
  assert.equal(new URL(page.url()).searchParams.get("window"), "7d");
  await go("#place=10000");
  await part("observation-times").getByText("Observation times are unavailable.").waitFor();
  assert.equal(await count.innerText(), "6");
  assert.doesNotMatch(await part("last").innerText(), /Last seen/);
  await part("weather").getByText("No current forecast is available.").waitFor();

  // Two fires of the same district share a point. Only one appears in the Map's fire groups.
  await page.route("**/*-directory.json", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const large = data.items.find(item => item.id === dossierIds.large);
    Object.assign(large, { district_name: "Demo District", last_seen: "2026-11-18T08:23:00Z" });
    data.items.push({ ...large, id: dossierIds.absent });
    await route.fulfill({ json: data });
  });
  const largeCount = part("large-count"), mode = part("mode");
  await go("?window=7d#place=999-9999");
  const before = await part("canvas").locator("canvas").elementHandle();
  await mode.getByRole("button", { name: "Large fires" }).press("Enter");
  await largeCount.waitFor();
  assert.equal(await largeCount.innerText(), "2");
  assert.equal(await before.evaluate(canvas => canvas === document.querySelector("[data-canvas] canvas")), true);
  assert.equal(new URL(page.url()).hash, "#place=999-9999");
  assert.match(await part("legend").innerText(), /Dots can overlap/);
  await part("fire-rows").locator("li").nth(1).waitFor();
  assert.equal(await part("fire-rows").locator("li").count(), 2);
  await mode.getByRole("button", { name: "All hotspots" }).press("Enter");
  await count.waitFor();
  await page.goBack();
  await largeCount.waitFor();
  await page.goto(url + "large-fires/?window=7d&state=999&district=9999");
  await largeCount.waitFor();
  assert.equal(await largeCount.innerText(), "2");
  assert.equal(new URL(page.url()).pathname, "/");
  assert.equal(new URL(page.url()).hash, "#place=999-9999");
  assert.equal(new URL(page.url()).searchParams.has("district"), false);
  const numbers = part("large-numbers");
  const onlyLarge = async () => {
    await part("unit").getByText("large possible fires in 7 days", { exact: true }).waitFor();
    assert.equal(await part("count").innerText(), "2");
    assert.equal(await part("large").isVisible(), false, "The same number does not stand there twice");
  };
  await numbers.press("Enter");
  await onlyLarge();
  assert.equal(await part("meaning").innerText(), "Not confirmed.");
  assert.equal(new URL(page.url()).search + new URL(page.url()).hash, "?large=1&state=999&district=9999#7d");
  assert.equal(await page.getByRole("switch", { name: "Large fires only" }).getAttribute("aria-checked"), "true");
  await part("map").press("Enter");
  await largeCount.getByText("2", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "#place=999-9999");
  await page.goBack();
  await onlyLarge();
  const fire = part("fire-rows").locator(`a[href*="fire=${dossierIds.large}"]`);
  await fire.waitFor();
  const fireAddress = new URL(await fire.getAttribute("href"), url);
  assert.equal(fireAddress.searchParams.get("window"), "7d");
  assert.equal(fireAddress.searchParams.get("large"), "1");
  assert.equal(fireAddress.hash, "#place=999-9999");
  await fire.press("Enter");
  await page.getByRole("heading", { name: "Possible fire in Example" }).waitFor();
  await part("fire-all").press("Enter");
  await onlyLarge();
  assert.equal(new URL(page.url()).search + new URL(page.url()).hash, "?large=1&state=999&district=9999#7d");
  await page.goBack();
  await page.getByRole("heading", { name: "Possible fire in Example" }).waitFor();
  await part("fire-numbers").press("Enter");
  await page.getByRole("heading", { name: "Demo District", level: 1 }).waitFor();
  await part("large").getByText("2", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).search + new URL(page.url()).hash, "?place=999-9999&large=1#7d");
  await part("map").press("Enter");
  await largeCount.getByText("2", { exact: true }).waitFor();
  await page.goto(url + "places/#7d");
  await page.getByRole("row", { name: /^Demo State/ }).getByRole("cell", { name: "2", exact: true }).waitFor();
  await page.getByRole("row", { name: /^Demo State/ }).getByRole("link").press("Enter");
  await part("large").getByText("2", { exact: true }).waitFor();
  const district = part("districts").getByRole("row", { name: /^Demo District/ });
  await district.getByRole("cell", { name: "2", exact: true }).waitFor();
  await district.getByRole("link").press("Enter");
  await part("large").getByText("2", { exact: true }).waitFor();
  await part("map").press("Enter");
  await count.waitFor();
  await part("page").press("Enter");
  await part("large").getByText("2", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "#7d");
  await page.goBack();
  await count.waitFor();
  assert.equal(new URL(page.url()).hash, "#place=999-9999");
  await page.unroute("**/*-directory.json");

  await page.goto(url + "map/?window=7d&hotspot=1#place=999");
  await part("group-title").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("hotspot"), "1");
  assert.equal(new URL(page.url()).hash, "#place=999");
  await page.goto(url + "?large=1&window=7d&view=78.3800,22.4600,7.00&background=satellite");
  await largeCount.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("large"), "1");
  assert.match(new URL(page.url()).searchParams.get("view"), /^78\.38/);
  assert.equal(new URL(page.url()).searchParams.get("background"), "satellite");
  await change("fire-groups.json", data => { data.groups.find(item => item.id === "3").steady = true; });
  await go("?satellite=Sentinel-3A#place=9999");
  assert.equal(await count.innerText(), "0", "Matching steady heat is separate");
  assert.doesNotMatch(await part("last").innerText(), /Last seen/);
  await page.unroute("**/fire-groups.json");
  await page.evaluate(() => localStorage.clear());
  await go("");
  await tab("My places").click();
  await part("mine").getByText(/choose “Save place”/).waitFor();
  await page.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new Error("Blocked"); } }));
  await go("#place=999");
  await part("save").click();
  await part("save-status").filter({ hasText: /does not allow saving/ }).waitFor();
  await part("back").click();
  await tab("My places").click();
  await part("mine").getByText(/does not allow saving/).waitFor();
  assert.deepEqual(errors, []);

  await page.clock.setFixedTime(new Date(+fixtureTime + 4 * 3_600_000));
  await go("#place=9999");
  assert.match(await part("delay").innerText(), /delayed.*4 hours old/);
  await part("weather").getByText("No current forecast is available.").waitFor();
  await page.clock.setFixedTime(fixtureTime);
  await change("published/latest.json", pointer => {
    delete pointer.official_alerts;
    delete pointer.weather_forecast;
  });
  await go("#place=9999");
  await part("official-missing").waitFor();
  assert.ok(!await part("official-line").isVisible());
  await part("weather").getByText("No current forecast is available.").waitFor();
  await page.unroute("**/published/latest.json");
  for (const path of ["official-alerts.json", "forecast/20-76.json", "hotspots-24h.geojson", "freshness.json",
    "areas/states.json", "seasons/2025/summary.json"]) await fail(path);
  await go("#place=9999");
  await part("official-missing").waitFor();
  await part("weather").getByText("Couldn’t load the forecast.").waitFor();
  await part("observation-times").getByText("Observation times are unavailable.").waitFor();
  await part("info").click();
  await part("feeds").getByText("Feed checks are unavailable.").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await count.innerText(), "19");
  await time("Season").click();
  await part("comparison").filter({ hasText: "The comparison is unavailable." }).waitFor();
  assert.equal(await count.innerText(), "193");
  await part("back").click();
  await part("back").click();
  await tab("States").click();
  await part("none").filter({ hasText: "Couldn’t load these places." }).waitFor();
  assert.equal(await count.innerText(), "6,400");
  assert.ok(!await part("failed").isVisible());
  await change("areas/district/9999/summary.json", data => { delete data.periods.last_24h.map_detections; });
  await page.goto(url + "#place=9999");
  await part("loading-count").filter({ hasText: "The count for this time is unavailable." }).waitFor();
  assert.ok(!await count.isVisible(), "Missing totals are not zero");
  await page.unroute("**/areas/district/9999/summary.json");
  await fail("areas/district/9999/summary.json");
  await page.reload();
  await part("loading-count").filter({ hasText: "Couldn’t load the numbers for this place." }).waitFor();
  assert.ok(!await count.isVisible());
  assert.deepEqual(errors.filter(message => !/Failed to load resource.*503/.test(message)), []);
  await close();
}
