import assert from "node:assert/strict";
import { testCounter } from "./check-visits.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

export async function checkParks({ browser, url, sizes, axe, pictureServices }) {
  const context = await browser.newContext({ viewport: sizes.desktop, reducedMotion: "reduce" });
  const page = await context.newPage();
  const engine = browser.browserType().name(), host = new URL(url).host;
  const errors = [], requests = [], posted = [];
  await page.clock.setFixedTime(new Date(fixtureTime));
  await page.addInitScript(() => Object.defineProperty(navigator, "webdriver", { value: false }));
  await context.route(testCounter.url, route => {
    posted.push(JSON.parse(route.request().postData()));
    return route.fulfill({ json: {}, headers: { "Access-Control-Allow-Origin": "*" } });
  });
  page.on("pageerror", ({ name, message }) => {
    // WebKit can report canceled fixture tiles when the view changes.
    const interrupted = engine === "webkit" && message.includes(`${host}/`) && message.endsWith("due to access control checks.");
    const tile = /\/(?:synthetic-india-(?:base|canopy|places)\.pmtiles|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) due to/i.test(message);
    if (!interrupted || !tile) errors.push(`${name}: ${message}`);
  });
  page.on("request", request => requests.push(request.url()));
  // The address changes before the numbers do, so wait for the number itself.
  const count = (name, text) => page.locator(`[data-park-${name}]:visible`).filter({ hasText: new RegExp(`^${text}$`) }).first().waitFor();
  const row = name => page.getByRole("row", { name: new RegExp(name) });
  async function visit(path = "") {
    await page.waitForLoadState("networkidle");
    await page.goto(url + path);
    await page.waitForLoadState("networkidle");
  }
  try {
    await visit();
    await page.locator("[data-summary]:visible").waitFor();
    const { parks } = await (await page.request.get(url + "published/latest.json")).json();
    assert.ok(!requests.includes(url + "published/" + parks), "A cold map needs no park index");
    assert.ok(!requests.some(request => request.endsWith("-demo-park.json")), "A cold map needs no park record");
    await page.getByRole("button", { name: "Search place or fire ID" }).click();
    await page.getByRole("dialog").getByRole("combobox").fill("demo");
    const option = page.getByRole("option", { name: /Demo National Park/ });
    await option.waitFor();
    assert.deepEqual(await page.getByRole("listbox").getByRole("group").evaluateAll(groups =>
      groups.map(group => group.querySelector(".search-group-label").textContent)), ["States and territories", "Parks and tiger reserves", "Districts"]);
    assert.ok(await page.getByRole("option").count() <= 15);
    await option.click();
    await page.waitForURL("**/?park=demo-park");
    const panel = page.locator("[data-park-panel]");
    await panel.locator("[data-park-readout]:visible").waitFor();
    await page.locator(".map-park-name").waitFor();
    await count("inside", "0");
    await count("around", "0");
    await page.getByText("No hotspots seen in the last 24 hours.").waitFor();
    assert.equal(await panel.locator("[data-park-other]").isVisible(), false);
    await panel.getByRole("button", { name: "See the last 7 days" }).click();
    await page.waitForURL("**/?park=demo-park&window=7d");
    await page.locator("[data-park-readout]:visible").waitFor();
    await count("inside", "30");
    await count("around", "2");
    await page.goBack();
    await page.waitForURL("**/?park=demo-park");
    await page.locator("[data-park-readout]:visible").waitFor();
    await count("inside", "0");
    await page.getByRole("button", { name: /Save place: Demo National Park/ }).click();
    await page.locator("[data-month]:visible").selectOption("2024-25");
    await page.waitForURL("**/?park=demo-park&window=2024-25");
    await page.locator("[data-park-readout]:visible").waitFor();
    await count("inside", "30");
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.locator("[data-park-readout]:visible").waitFor();
    await count("inside", "30");
    assert.equal(await page.getByRole("link", { name: /Park areas/ }).getAttribute("href"), "https://www.openstreetmap.org/copyright");
    await page.waitForLoadState("networkidle");
    await page.getByRole("link", { name: "See the numbers" }).click();
    await page.waitForURL("**/parks/demo-park/#2024-25");
    await page.getByRole("heading", { name: "Demo National Park", exact: true }).waitFor();
    await count("inside", "30");
    assert.equal(await page.locator("canvas").count(), 0);
    assert.match(await row("2023–24").innerText(), /part season from February 2024/);
    assert.equal(await page.locator('meta[name="visit"]').count(), 0);
    await page.getByRole("button", { name: "Up to 10 km around", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "Up to 10 km around", exact: true }).getAttribute("aria-pressed"), "true");
    await page.getByRole("link", { name: "Parks and tiger reserves", exact: true }).click();
    await page.waitForURL("**/parks/#2024-25");
    await page.waitForLoadState("networkidle");
    assert.deepEqual(await page.locator("[data-park-list-rows] tbody th").allTextContents().then(rows => rows.map(text => text.trim().split(/ · /)[0])),
      ["Demo National Park National park", "Quiet Tiger Reserve Tiger reserve"]);
    assert.equal(await page.locator('meta[name="visit"]').count(), 0);
    await page.getByLabel("Find a park or tiger reserve").fill("Example Grove");
    assert.equal(await page.locator("[data-park-list-rows] tbody tr").count(), 1);
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await page.getByLabel("Find a park or tiger reserve").inputValue(), "Example Grove");
    await page.getByLabel("State", { exact: true }).selectOption("999");
    await page.getByRole("button", { name: "My places", exact: true }).click();
    assert.match(await page.locator("[data-park-saved]").innerText(), /Demo National Park[\s\S]*30 inside · 1 up to 10 km around/);

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: sizes.phone.height });
      for (const path of ["parks/", "parks/demo-park/", "?park=demo-park&window=2026-03"]) {
        await visit(path);
        if (path.startsWith("?")) {
          await page.locator("[data-park-readout]:visible").waitFor();
          await page.waitForLoadState("networkidle");
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${path} overflows at ${width}px`);
      }
    }
    await visit("places/");
    await page.getByRole("link", { name: "Parks and tiger reserves" }).waitFor();
    await page.locator("[data-mine-rows]").getByRole("link", { name: /Demo National Park/ }).waitFor();
    await visit("places/demo-state-999/demo-district-9999/");
    await page.locator("[data-parks-here]").getByRole("link", { name: "Demo National Park" }).waitFor();
    // A park's own file starts with the map's files, not after them.
    const early = page.waitForRequest(request => request.url().endsWith("-demo-park.json") || request.url().endsWith("/demo-park.json"));
    early.catch(() => { /* The held file reports it. */ });
    const { fire_groups } = await (await page.request.get(url + "published/latest.json")).json();
    await page.route(url + "published/" + fire_groups, async route => {
      await early;
      await route.continue();
    }, { times: 1 });
    await visit("?park=demo-park");
    await page.locator("[data-park-readout]:visible").waitFor();
    await page.getByRole("button", { name: "Demo State", exact: true }).click();
    await page.waitForURL("**/#place=999");
    await page.locator("[data-parks-here]").getByRole("link", { name: "Demo National Park" }).waitFor();
    await page.waitForLoadState("networkidle");

    await visit("parks/view/?park=demo-park#7d");
    await page.getByRole("heading", { name: "Demo National Park", exact: true }).waitFor();
    await page.locator("[data-park-content]:visible").waitFor();
    await count("inside", "30");
    assert.equal(await page.locator('meta[name="visit"]').count(), 0);

    await visit("parks/quiet-park/");
    if (engine === "chromium") await axe(page, "Park numbers");
    await page.getByRole("button", { name: "Search place or fire ID" }).click();
    await page.getByRole("dialog").getByRole("combobox").fill("Example Grove");
    await page.getByRole("option", { name: /Demo National Park/ }).waitFor();
    await page.getByRole("dialog").getByRole("combobox").press("ArrowDown");
    await page.getByRole("dialog").getByRole("combobox").press("Enter");
    await page.waitForURL("**/parks/demo-park/");
    assert.ok(posted.some(({ type, payload }) => type === "event" && payload.url === "/" && !payload.name));
    assert.doesNotMatch(JSON.stringify(posted), /demo-park|Demo National Park|\/parks\//);

    await page.setViewportSize(sizes.desktop);
    // The park page asks for the same file, and it has no map to wait for.
    await page.waitForLoadState("networkidle");
    await pictureServices(page, { nasa: ["2026-04-13"], microsoft: [] }, url);
    // Let the canvas start while the park is still loading.
    await page.route(url + "published/" + parks, async route => {
      await page.locator("[data-stage][data-ready]").waitFor();
      await route.continue();
    }, { times: 1 });
    await visit("?park=demo-park");
    const picture = page.locator("[data-satellite]");
    const credit = page.locator("[data-credit-line]");
    const nasa = credit.getByText(/Picture: NASA GIBS/);
    await picture.getByRole("radio", { name: "Latest", exact: true }).press("Space");
    await nasa.waitFor();
    await page.getByRole("button", { name: "7 days", exact: true }).click();
    await nasa.waitFor();
    await page.getByRole("button", { name: "Season", exact: true }).click();
    await nasa.waitFor();
    await panel.getByText("About 1 hotspot on other land", { exact: true }).waitFor();
    await page.locator("[data-month]:visible").selectOption("2024-25");
    await picture.waitFor({ state: "hidden" });
    await credit.getByText(/Tree cover: ESA WorldCover 2021/).waitFor();
    await page.getByRole("button", { name: "Back to 24 hours", exact: true }).click();
    await nasa.waitFor();
    await picture.getByRole("radio", { name: "Map", exact: true }).press("Space");
    await page.waitForLoadState("networkidle");
    await page.locator("[data-trouble]").waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } catch (cause) {
    const shown = await page.locator("main").innerText({ timeout: 2_000 }).catch(() => "");
    throw new Error(`${engine} could not check ${page.url()}
${errors.join("\n")}
${shown.slice(0, 500)}`, { cause });
  } finally {
    await context.close();
  }
}
