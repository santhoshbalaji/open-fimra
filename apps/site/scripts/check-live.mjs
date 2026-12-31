import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deserialize } from "flatgeobuf/lib/mjs/geojson.js";
import { buildDossiers, dossierIds } from "./dossier-fixture.mjs";
import { buildPublication, fixtureRecurrenceLabel, fixtureTime } from "./fire-map-fixture.mjs";
import { checkAddresses } from "./check-addresses.mjs";
import { checkFirePage } from "./check-fire-page.mjs";
import { checkLayout } from "./check-layout.mjs";
import { checkMonths } from "./check-months.mjs";
import { checkStateRates } from "./check-state-rates.mjs";
import { checkMapFacts, checkOtherLand } from "./check-map-facts.mjs";
import { checkMapPanel } from "./check-map-panel.mjs";
import { checkSafariMap, checkSeasonAndHome } from "./check-season-map.mjs";
import { checkSearch, checkRobots, checkRenderedHeadings, checkPublishedFacts } from "./check-search.mjs";
import { checkParks } from "./check-parks.mjs";
import { checkNearbyHistory } from "./check-nearby-history.mjs";
import { checkSitePages } from "./check-site-pages.mjs";
import { checkVisits, testCounter } from "./check-visits.mjs";
import { checkSlow } from "./check-slow.mjs";
import { serveDist } from "./serve-dist.mjs";

const state = "places/?place=demo-state-999";
const district = state + "/demo-district-9999";
const fire = name => "?fire=" + dossierIds[name];
const routes = { states: "places/", state, district, season: "season/", fires: "fires/#season", about: "methods/#fire-feed-methods" };
const fireRoutes = { fire: fire("large"), heat: fire("heat") };
const mapReady = "[data-stage][data-ready]";

async function buildFixtureSite(root, siteUrl, missing = false, counter = false, parks = false, seenBefore = false) {
  const dist = join(root, "dist"), published = join(root, "published");
  await buildPublication(published, { parks, seenBefore });
  await buildDossiers(published);
  const env = { ...process.env };
  delete env.SITE_URL;
  if (siteUrl) env.SITE_URL = siteUrl;
  if (missing) {
    const pointer = JSON.parse(await readFile(join(published, "latest.json"), "utf8"));
    await rm(join(published, dirname(pointer.manifest), "areas/district/9999/seasons/2024.json"));
  }
  delete env.SITE_BUILD_DATA_URL;
  if (siteUrl) env.SITE_BUILD_DATA_URL = new URL("/published/", siteUrl).href;
  const build = spawn(process.execPath, ["node_modules/astro/astro.js", "build", "--outDir", dist], {
    env: { ...env, SITE_BASE: "/", PUBLIC_FIRE_DOSSIER: "1", PUBLIC_RECURRENCE: "1",
      PUBLIC_FARMLAND_RULE: "1", PUBLIC_SATELLITE_PICTURES: "1", PUBLIC_SHARP_SATELLITE: "1", PUBLIC_DETAILED_SATELLITE_KEY: "test-key",
      PUBLIC_FIRE_IMAGERY_CROPS: "1", PUBLIC_FIRE_GROUND_REPORTS: "1", PUBLIC_FIRE_WEATHER_OUTLOOK: "1", PUBLIC_FIRE_MAP_DATA_URL: "/published/",
      PUBLIC_VISIT_COUNTER_URL: counter ? testCounter.url : "", PUBLIC_VISIT_COUNTER_WEBSITE: counter ? testCounter.website : "" },
    stdio: missing ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  let output = "";
  build.stdout?.on("data", chunk => { output += chunk; });
  build.stderr?.on("data", chunk => { output += chunk; });
  const [code] = await once(build, "close");
  if (missing) {
    assert.notEqual(code, 0, "A missing publication file fails the build");
    assert.match(output, /Could not build facts for demo-state-999\/demo-district-9999/);
  } else assert.equal(code, 0, "Public site fixture build");
  return { dist, published };
}

export async function checkSeasonMap({ browser, webkit, sizes }) {
  const root = await mkdtemp(join(process.cwd(), "node_modules", ".season-map-"));
  let site, safari;
  try {
    const { dist, published } = await buildFixtureSite(root);
    site = await serveDist({ base: "/", directory: dist, published: () => published });
    await checkOtherLand(browser, site.url, sizes);
    await checkSeasonAndHome(browser, site.url, sizes);
    const start = performance.now();
    safari = await webkit.launch();
    await checkOtherLand(safari, site.url, sizes);
    await checkSafariMap(safari, site.url);
    console.log(`WebKit hotspot pixels, selected place and other-land cards passed in ${((performance.now() - start) / 1000).toFixed(1)} s`);
  } finally {
    await safari?.close();
    if (site) await new Promise(resolve => site.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

export async function checkSlowSite({ browser, sizes }) {
  const root = await mkdtemp(join(process.cwd(), "node_modules", ".site-slow-"));
  try {
    const { dist, published } = await buildFixtureSite(root);
    await checkSlow({ browser, directory: dist, published, sizes, captures: process.env.SITE_LOOK_CAPTURES });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withSite({ browser, sizes, counter, parks, seenBefore }, registered, check) {
  // Astro shares its .astro build output when --outDir is outside the working directory.
  const root = await mkdtemp(join(process.cwd(), "node_modules", ".site-check-"));
  let site;
  try {
    site = await serveDist({ base: "/", directory: join(root, "dist"), published: () => join(root, "published") });
    await buildFixtureSite(root, registered ? site.url : undefined, false, counter, parks, seenBefore);
    const { url } = site;

    async function open(path, { measure = false, ...options } = {}, ready = "[data-panel-content]", engine = browser) {
      const context = await engine.newContext({ viewport: sizes.desktop, reducedMotion: "reduce", ...options });
      const page = await context.newPage();
      const errors = [];
      const requests = [], transfers = [];
      if (measure) page.on("requestfinished", request => {
        const size = request.sizes().then(value => value.responseHeadersSize + value.responseBodySize);
        // An interaction can close its page before a finished request's sizes arrive.
        void size.catch(() => {});
        transfers.push(size);
      });
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      page.on("request", request => {
        requests.push(request);
        if (!request.url().startsWith(url) && !request.url().startsWith("blob:")) errors.push(request.url());
      });
      await page.clock.setFixedTime(new Date(fixtureTime));
      await page.goto(url + path);
      try {
        await page.locator(ready).filter({ visible: true }).first().waitFor();
      } catch (cause) {
        const status = await page.locator("[data-async=error]:visible, [data-fire-wait]:visible").allTextContents();
        throw new Error(`${path || "/"} did not show ${ready}. ${[...status, ...errors].join(" ")}`, { cause });
      }
      return { page, errors, requests, bytes: async () => (await Promise.all(transfers)).reduce((sum, size) => sum + size, 0),
        close: () => context.close() };
    }

    await check({ open, url, dist: join(root, "dist") });
  } finally {
    if (site) await new Promise(resolve => site.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

export async function checkNearbySite({ browser, webkit, sizes, axe }) {
  await withSite({ browser, sizes, seenBefore: true, counter: true }, true, async ({ url }) => {
    const safari = await webkit.launch();
    try {
      await checkNearbyHistory({ browser, url, viewport: sizes.desktop, axe });
      await checkNearbyHistory({ browser: safari, url, viewport: sizes.phone, axe });
    } finally { await safari.close(); }
  });
}

export async function checkPublicPages({ browser, webkit, axe, sizes }) {
  const site = await serveDist({ base: process.env.SITE_BASE ?? "/open-fimra/" });
  const page = await browser.newPage({ javaScriptEnabled: false, viewport: sizes.phone });
  try {
    checkRobots(await (await page.request.get(site.url + "robots.txt")).text(), site.url);
    for (const [path, url] of [["map/?window=7d#place=999", ""], ["large-fires/", "?large=1&window=7d"]]) {
      await page.goto(site.url + path);
      await page.waitForURL(site.url + url);
      await page.getByText("This copy of the site has no published hotspots.").waitFor();
      assert.equal(await page.locator("canvas").count(), 0);
      assert.equal(await page.locator("[data-public-notice] a[href='tel:112']").count(), 1);
    }
    for (const path of ["fires/", "fire-panel/", "briefs/"]) {
      assert.equal((await page.request.get(site.url + path)).status(), 404, `${path} defaults off`);
    }
    for (const path of ["", "methods/", "data/", "places/", "season/"]) {
      const response = await page.request.get(site.url + path);
      assert.equal(response.status(), 200, path);
      assert.doesNotMatch(await response.text(), /id="detection-recurrence"|id="fire-weather-outlook"|data-satellite-details|Global Imagery Browse Services/);
    }
  } finally {
    await page.close();
    await new Promise(resolve => site.server.close(resolve));
  }

  await withSite({ browser, sizes, counter: true }, true, async ({ open, url, dist }) => {
    const safari = await webkit.launch();
    try {
      for (const engine of [browser, safari]) await checkVisits({ browser: engine, url, sizes, pictureServices });
    } finally { await safari.close(); }
    await checkSearch(browser, url, dist);
    await checkRenderedHeadings(browser, url);
    await checkPublishedFacts(webkit, url, sizes);
    await checkAddresses({ open, url });
    await checkSitePages({ open, url, axe, sizes });
  });

  await withSite({ browser, sizes, parks: true, counter: true }, true, async ({ url, dist }) => {
    await checkSearch(browser, url, dist);
    const safari = await webkit.launch();
    try {
      for (const engine of [browser, safari]) await checkParks({ browser: engine, url, sizes, axe, pictureServices });
    } finally { await safari.close(); }
  });

  const missing = await mkdtemp(join(process.cwd(), "node_modules", ".site-missing-"));
  const missingSite = await serveDist({ base: "/", directory: join(missing, "dist"), published: () => join(missing, "published") });
  try {
    await buildFixtureSite(missing, missingSite.url, true);
    console.log("The build fails when a required district season cannot load");
  } finally {
    await new Promise(resolve => missingSite.server.close(resolve));
    await rm(missing, { recursive: true, force: true });
  }
}

/** The text of a page without the official alerts, which are the words of another agency. */
async function ownWords(page) {
  let text = await page.locator("body").innerText();
  for (const part of await page.locator("[data-official], [data-official-line]").all()) {
    if (await part.isVisible()) text = text.replace(await part.innerText(), "");
  }
  return text;
}

/** Stand in for NASA, Microsoft and Esri. The lists hold days, and a cloudy day is white. */
async function pictureServices(page, days, url) {
  const [ground, cloud] = await page.evaluate(() => ["#3a4a2a", "#f0f0f0"].map(colour => {
    const ctx = Object.assign(document.createElement("canvas"), { width: 256, height: 256 }).getContext("2d");
    ctx.fillStyle = colour;
    ctx.fillRect(0, 0, 256, 256);
    return ctx.canvas.toDataURL().split(",")[1];
  })).then(images => images.map(image => Buffer.from(image, "base64")));
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
  const seen = { esri: 0, checks: 0, microsoft: 0, lists: 0, busy: 0, names: 0, atOnce: 0, most: 0 };
  await page.route("https://cmr.earthdata.nasa.gov/**", route => route.fulfill({ headers, json: { feed: { entry:
    days.nasa.map(day => ({ title: "HLS.S30.T43PEQ", time_start: `${day}T05:00:00Z` })) } } }));
  await page.route("https://gibs.earthdata.nasa.gov/**", route => route.fulfill({ headers, contentType: "image/png", body: ground }));
  await page.route("https://planetarycomputer.microsoft.com/**", async route => {
    const request = route.request(), address = request.url();
    seen.microsoft++;
    if (days.down) return route.fulfill({ status: 400, headers });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    // The first list is refused once too.
    if (address.includes("/stac/") && !seen.lists++) return route.fulfill({ status: 503, headers });
    if (address.includes("/stac/")) return route.fulfill({ headers, json: { features:
      days.microsoft.map(day => ({ properties: { datetime: `${day}T05:00:00.024Z` } })) } });
    if (address.endsWith("/register")) return route.fulfill({ headers,
      json: { searchid: `${/\d{4}-\d{2}-\d{2}/.exec(request.postData())[0]}-${seen.names++}` } });
    seen.most = Math.max(seen.most, ++seen.atOnce);
    await new Promise(resolve => setTimeout(resolve, 20));
    seen.atOnce--;
    const [, name, day] = /mosaic\/((\d{4}-\d{2}-\d{2})-\d+)\//.exec(address);
    if (name === days.forgotten) return route.fulfill({ status: 404, headers, json: { error: "Unknown search ID." } });
    // The first full tile is refused once, as on a busy day.
    if (address.includes("@2x") && !seen.busy++) return route.fulfill({ status: 503, headers, json: { error: { code: "ApiServiceUnavailable" } } });
    return route.fulfill({ headers, contentType: "image/png", body: day === days.cloudy ? cloud : ground });
  });
  await page.route("https://*.arcgis.com/**", route => {
    const address = new URL(route.request().url());
    seen.checks++;
    assert.equal(address.searchParams.get("token"), "test-key");
    assert.equal(route.request().headers().referer, url, "Esri accepts the key from our address only");
    if (address.host.startsWith("basemapstyles")) return route.fulfill({ status: days.esriDown ? 401 : 200, headers, json: {} });
    seen.esri++;
    return route.fulfill({ headers, contentType: "image/png", body: ground });
  });
  await page.route("https://services.arcgisonline.com/**", route => route.fulfill({ headers, json: { features: [
    { attributes: { SRC_DATE: days.esri ?? null, MinMapLevel: 12, MaxMapLevel: 18 } }] } }));
  return seen;
}

const pixels = page => page.locator("[data-drawn] canvas").evaluate(canvas => canvas.toDataURL());

async function mapPatch(page, size, dx = 0, dy = 0) {
  const { x, y, width, height } = await page.locator("[data-canvas]").boundingBox();
  return page.screenshot({ scale: "css", clip: { x: Math.round(x + width / 2 + dx - size / 2),
    y: Math.round(y + height / 2 + dy - size / 2), width: size, height: size } });
}

async function checkPageRoutes({ open, axe, sizes, captures, paths }) {
  // Each open fire runs the full map. Check one route at a time to limit the number of live maps.
  for (const [name, path] of Object.entries(paths)) {
    const viewports = ["fire", "heat"].includes(name) ? { ...sizes, laptop: { width: 1024, height: 768 } } : sizes;
    await Promise.all(Object.entries(viewports).map(async ([size, viewport]) => {
      for (const colorScheme of ["light", "dark"]) {
        const { page, errors, bytes, close } = await open(path, { viewport, colorScheme, measure: size === "phone" });
        await page.waitForLoadState("networkidle");
        if (size === "phone") {
          const initial = await bytes();
          const limit = Object.hasOwn(fireRoutes, name) ? 650_000 : 250_000;
          assert.ok(initial > 0 && initial <= limit, `${name}: ${initial} bytes first view`);
        }
        const notice = page.locator("[data-public-notice]");
        assert.match(await notice.innerText(), /Not an official government service\./);
        assert.equal(await notice.getByRole("link", { name: "112", exact: true }).getAttribute("href"), "tel:112");
        assert.doesNotMatch(await ownWords(page), /\balert\b|undefined|NaN/i);
        if (["states", "state", "district", "fires"].includes(name)) {
          assert.equal(await page.locator("[data-map-picture], canvas").count(), 0, "The numbers page leaves the map out");
        }
        else if (["fire", "heat"].includes(name)) await page.locator("[data-canvas] canvas").waitFor();
        if (name === "season") {
          await page.locator("[data-busiest]").scrollIntoViewIfNeeded();
          await page.locator("[data-drawn] canvas").waitFor();
        }
        for (const numbers of await page.locator("summary").filter({ hasText: /^See the numbers$/ }).all()) await numbers.press("Enter");
        // Closed rows hold links and tables too.
        await page.locator("main details").evaluateAll(rows => rows.forEach(row => { row.open = true; }));
        await page.waitForLoadState("networkidle");
        await axe(page, `${name} ${size} ${colorScheme}`);
        if (captures) await page.screenshot({ path: join(captures, `${name}-${size}-${colorScheme}.png`), fullPage: true });
        assert.deepEqual(errors, [], `${name} ${size} ${colorScheme}`);
        await close();
      }
    }));
  }

}

async function checkReflow({ open, paths }) {
  for (const path of paths) {
    const { page, close } = await open(path, { viewport: { width: 320, height: 700 } }, "h1");
    await page.waitForLoadState("networkidle");
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    // The longest name of a district has no space.
    await page.evaluate(() => { for (const name of document.querySelectorAll(".places li > * > span:first-of-type")) name.prepend("Thiruvananthapuram"); });
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 320, `${path} reflows to ${width}px`);
    await close();
  }
}

const checks = {
  async map({ open, url, axe, sizes, captures }) {
    await checkMapPanel({ open, url, axe, mapReady });
    for (const [name, path] of Object.entries({ map: "", "map place": "#place=999", "map fire": "?hotspot=1", "large fires": "?large=1&window=7d", "large fires in a state": "?large=1&window=7d#place=999" })) {
      await Promise.all(Object.entries(sizes).map(async ([size, viewport]) => {
        for (const colorScheme of ["light", "dark"]) {
          const { page, errors, bytes, close } = await open(path, { viewport, colorScheme, measure: true }, mapReady);
          if (name.startsWith("large fires")) {
            await page.locator("[data-large-count]").waitFor();
            const mode = page.getByRole("group", { name: "Map view" });
            assert.equal(await mode.getByRole("button", { name: "Large fires", pressed: true }).count(), 1);
            assert.equal(await page.getByRole("button", { name: "Layers" }).count(), 1);
            assert.equal(await page.getByRole("button", { name: "Filters" }).count(), 1);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
          }
          await page.waitForLoadState("networkidle");
          const initial = await bytes();
          assert.ok(initial > 0 && initial <= 650_000, `${name}: ${initial} bytes first view`);
          const notice = page.locator("[data-public-notice]");
          assert.match(await notice.innerText(), /Not an official government service\./);
          assert.equal(await notice.getByRole("link", { name: "112", exact: true }).getAttribute("href"), "tel:112");
          assert.match(await page.locator("[data-credit-line]").innerText(), /Boundaries: Survey of India/);
          assert.doesNotMatch(await ownWords(page), /\balert\b|undefined|NaN/i);
          assert.equal(await page.locator("[data-trouble]").isVisible(), false, `${name} loads every part of the map`);
          await axe(page, `${name} ${size} ${colorScheme}`);
          if (captures) await page.screenshot({ path: join(captures, `${name}-${size}-${colorScheme}.png`), fullPage: true });
          assert.deepEqual(errors, [], `${name} ${size} ${colorScheme}`);
          await close();
        }
      }));
    }

    {
      const { page, errors, close } = await open("", {}, mapReady);
      const rows = page.locator("[data-rows] li");
      const heading = name => page.getByRole("heading", { name, level: 2 }).waitFor();
      const button = name => page.getByRole("button", { name, exact: true });
      const count = page.locator("[data-count]");
      const query = () => new URL(page.url()).searchParams;
      await heading("India");
      await page.getByRole("tab", { name: "Top districts", selected: true }).waitFor();
      assert.equal(await rows.count(), 2);
      await page.getByRole("tab", { name: "States" }).press("Enter");
      assert.equal(await rows.count(), 2, "Both fixture states with hotspots appear");
      await button("See all 36 states and territories").press("Enter");
      assert.equal(await rows.count(), 36);
      await rows.getByRole("button", { name: /^Demo State/ }).press("Enter");
      await heading("Demo State");
      await count.waitFor();
      assert.equal(await count.innerText(), "25");
      assert.equal(new URL(page.url()).hash, "#place=999");
      assert.equal(await page.getByRole("link", { name: "See the numbers", exact: true }).getAttribute("href"), "/" + state);
      await button("25 on other land").press("Enter");
      await page.getByText("hotspots on other land", { exact: true }).waitFor();
      assert.equal(query().get("land"), "other");
      assert.match(await page.locator("[data-legend]").innerText(), /Areas about \d+(?:\.\d+)? km wide, not exact places/);
      await button("Season").press("Enter");
      await page.getByText("hotspots in forest or tree cover", { exact: true }).waitFor();
      await page.locator("[data-legend]").getByText("Heat since 1 Nov").waitFor();
      await button("7 days").press("Enter");
      await rows.getByRole("button", { name: /^Demo District/ }).press("Enter");
      await heading("Demo District");
      await rows.first().waitFor();
      assert.equal(await rows.count(), 4);
      assert.ok(!await page.locator("[data-steady-line]").isVisible());
      await page.locator("[data-info]").press("Enter");
      assert.equal(await page.locator("[data-steady-line]").innerText(), "1 of these is steady heat, which may be an industrial site.");
      await page.keyboard.press("Escape");
      assert.match(await rows.last().innerText(), /^Steady heat/);
      await button("24 hours").press("Enter");
      await page.waitForFunction(() => document.querySelectorAll("[data-rows] li").length === 3);
      const trigger = rows.first().getByRole("button");
      await trigger.press("Enter");
      await page.locator("[data-fire-board] [data-panel-title]").waitFor();
      assert.equal(await page.locator("[data-fire-board] [data-panel-title]").evaluate(node => node === document.activeElement), true);
      await heading("Possible fire in Example");
      await page.getByRole("radio", { name: "Latest" }).waitFor();
      assert.equal(query().get("fire"), dossierIds.tracked);
      assert.equal(new URL(page.url()).hash, "#place=999-9999");
      await page.goBack();
      await heading("Demo District");
      assert.equal(await trigger.evaluate(node => node === document.activeElement), true, "Focus goes back to the row");
      await page.goForward();
      await heading("Possible fire in Example");
      await page.reload();
      await heading("Possible fire in Example");
      await page.goBack();
      await heading("Demo District");
      await button("Demo State").press("Enter");
      await heading("Demo State");
      await page.locator(mapReady).waitFor();
      const layers = button("Layers");
      await layers.press("Enter");
      await axe(page, "map layers", "[data-stage]");
      await page.getByRole("checkbox", { name: "Tree cover" }).uncheck();
      assert.doesNotMatch(await page.locator("[data-legend]").innerText(), /Tree cover/, "The key names only what the map shows");
      await page.keyboard.press("Escape");
      assert.equal(await layers.evaluate(item => item === document.activeElement), true);
      await page.locator("[data-navigation] [data-back]").press("Enter");
      await heading("India");

      await page.goto(url + "map/?window=7d&view=75.5,29.5,6.8#place=999");
      await heading("Demo State");
      assert.equal(new URL(page.url()).pathname, "/", "Older map links open the home page");
      await count.waitFor();
      assert.equal(await count.innerText(), "80");
      await page.goto(url + "?view=75.5,29.5,6.8");
      await page.locator(mapReady).waitFor();
      await page.locator("[data-stage] canvas").click();
      await heading("Quiet And Still Territory");
      await page.goto(url + "?hotspot=4");
      await heading("Steady heat in Demo District");
      assert.equal(await button("7 days").isVisible(), false);
      assert.equal(query().get("window"), "7d", "An older hotspot opens the week");
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, errors, close } = await open("#place=999", {}, mapReady);
      const button = name => page.getByRole("button", { name, exact: true });
      const heading = name => page.getByRole("heading", { name, level: 2 }).waitFor();
      const panel = page.getByRole("dialog", { name: "Filters" });
      const count = page.locator("[data-count]");
      const query = () => Object.fromEntries(new URL(page.url()).searchParams);
      await button("Filters").press("Enter");
      await panel.getByText("3 of 3 marks shown, 3 possible fires.").waitFor();
      await axe(page, "map filters", "[data-stage]");
      if (captures) await page.screenshot({ path: join(captures, "filters.png") });
      assert.equal(await panel.getByRole("combobox", { name: "State" }).inputValue(), "999");
      await panel.getByRole("combobox", { name: "District" }).selectOption({ label: "Demo District" });
      await heading("Demo District");
      await panel.getByRole("checkbox", { name: "Large fires" }).check();
      await panel.getByText("0 large possible fires seen in the last 24 hours.").waitFor();
      assert.equal(await page.locator("[data-large-count]").innerText(), "0");
      assert.equal(await page.locator("[data-mode]").getByRole("button", { name: "Large fires", pressed: true }).count(), 1);
      assert.equal(query().large, "1");
      assert.equal(await page.locator("[data-days-section]").isVisible(), false, "The daily counts do not follow the filters");
      await panel.getByRole("checkbox", { name: "Large fires" }).uncheck();
      assert.equal(await panel.getByRole("combobox", { name: "Satellite" }).isVisible(), false, "Heat and satellite wait behind More");
      await panel.getByText("More", { exact: true }).press("Enter");
      await panel.getByRole("combobox", { name: "Satellite" }).selectOption("Sentinel-3A");
      await panel.getByText(/^1 of 3 marks shown/).waitFor();
      await panel.getByRole("combobox", { name: "Satellite" }).selectOption("");
      await panel.getByRole("combobox", { name: "Last seen" }).selectOption("6");
      await panel.getByRole("combobox", { name: "Heat output" }).selectOption("10");
      // Two marks have a point of 18.6 MW in the last 24 hours.
      await panel.getByText("2 of 3 marks shown, 2 possible fires.").waitFor();
      await button("Filters · 2").waitFor();
      assert.deepEqual(query(), { heat: "10", seen: "6" });
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await panel.getByRole("button", { name: "Copy link" }).press("Enter");
      await panel.getByText("Link copied.").waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), page.url());
      await page.keyboard.press("Escape");
      assert.equal(await panel.isVisible(), false);
      await button("Season").press("Enter");
      await page.getByText("Your filters work with 24 hours and 7 days, in forest or tree cover.").waitFor();
      await page.getByText("hotspots in forest or tree cover", { exact: true }).waitFor();
      await button("7 days").press("Enter");
      await page.getByText("Only 10 MW or more, seen in the last 6 hours", { exact: true }).waitFor();
      await button("Layers").press("Enter");
      await page.getByRole("checkbox", { name: "Steady heat" }).uncheck();
      assert.equal(query().hide, "steady");

      await page.goto(url);
      await heading("Demo District");
      assert.deepEqual(query(), { window: "7d", heat: "10", seen: "6", hide: "steady" }, "The browser remembers the last settings");
      await page.locator(mapReady).waitFor();
      await page.goto(url + "?window=7d");
      await heading("India");
      assert.deepEqual(query(), { window: "7d" }, "A link with its own settings wins");
      await page.goto(url);
      await heading("Demo District");
      await button("Clear filters").press("Enter");
      await page.getByText("hotspots in forest or tree cover", { exact: true }).waitFor();
      await button("Filters").press("Enter");
      await panel.getByRole("button", { name: "Clear all" }).press("Enter");
      await heading("India");
      await page.goBack();
      await heading("Demo District");
      await page.goForward();
      await heading("India");
      await page.goto(url + "?window=7d&satellite=NOAA-99");
      await page.getByText("This does not rule out fire.", { exact: true }).filter({ visible: true }).waitFor();
      assert.equal(await count.innerText(), "0");
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, errors, close } = await open("?window=7d", { viewport: { width: 1920, height: 1080 } }, mapReady);
      const heading = name => page.getByRole("heading", { name, level: 2 }).waitFor();
      const size = () => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
      const later = milliseconds => page.clock.runFor(milliseconds);
      // Small steps give a request time to finish. One long run would pass its time limit first, and the page would cancel it.
      const until = async (locator, state = "visible") => {
        for (let step = 0; step < 100; step++) {
          await later(2000);
          if (await locator.waitFor({ state, timeout: 100 }).then(() => true, () => false)) return;
        }
        assert.fail(`Not ${state} in time: ${locator}`);
      };
      await page.clock.install({ time: new Date(fixtureTime) });
      await page.reload();
      const bar = page.getByRole("group", { name: "TV view" });
      const ready = async () => { while (!await page.locator(mapReady).count()) await later(200); };
      await ready();
      await page.getByRole("button", { name: "TV view", exact: true }).press("Enter");
      await bar.waitFor();
      assert.ok(await size() > 20, "Text is larger on a TV");
      assert.equal(await page.locator("body > header").isVisible(), false);
      assert.match(await page.locator("[data-public-notice]").innerText(), /Not an official government service\./);
      assert.match(await page.locator("[data-credit-line]").innerText(), /Boundaries: Survey of India/);
      assert.equal(await page.locator("[data-tv-line]").innerText(), "The last 7 days");
      await axe(page, "TV view");
      if (captures) await page.screenshot({ path: join(captures, "tv.png") });
      await bar.getByRole("combobox", { name: "Places to show" }).selectOption("top");
      assert.equal(new URL(page.url()).search, "?window=7d&tv=1&tour=top");
      await later(61_000);
      await heading("Demo State");
      const states = page.locator("[data-rows]");

      // A newer publication replaces the numbers and keeps the view.
      const pointer = await page.evaluate(async () => (await fetch("/published/latest.json")).json());
      const counts = await page.evaluate(async path => (await fetch("/published/" + path)).json(), pointer.state_directory);
      counts.rows.find(([place]) => place.lgd_code === "999")[counts.periods.indexOf("last_7d") + 1] = 1234;
      await page.route("**/published/latest.json", route => route.fulfill({ json: { ...pointer, version: "synthetic-newer" } }));
      await page.route("**/published/" + pointer.state_directory, route => route.fulfill({ json: counts }));
      await bar.getByRole("combobox", { name: "Places to show" }).selectOption("");
      await page.evaluate(() => { location.hash = ""; });
      await heading("India");
      await page.getByRole("tab", { name: "States" }).press("Enter");
      await later(100_000);
      await until(states.locator("b").filter({ hasText: /^1,234 hotspots$/ }));
      assert.equal(new URL(page.url()).searchParams.get("tv"), "1");

      // Without a connection the last map stays, and says so.
      await page.route("**/published/latest.json", route => route.abort());
      await later(150_000);
      const problem = bar.getByText(/^No new data since \d\d:\d\d\. This is the last map\./);
      await until(problem);
      assert.ok(await states.locator("b").filter({ hasText: /^1,234 hotspots$/ }).isVisible());
      await page.unroute("**/published/latest.json");
      await until(problem, "hidden");
      await bar.getByRole("button", { name: "Exit TV view" }).press("Enter");
      assert.equal(await size(), 16);
      assert.equal(new URL(page.url()).search, "?window=7d");
      assert.deepEqual(errors.filter(error => !/ERR_FAILED/.test(error)), []);
      await close();
    }

    {
      const { page, errors, close } = await open("?window=7d", { geolocation: { longitude: 78.5, latitude: 22.6 } }, mapReady);
      const button = name => page.getByRole("button", { name, exact: true });
      const legend = page.locator("[data-legend]");
      await button("Play the week").press("Enter");
      const player = page.getByRole("group", { name: "The last 7 days" });
      await player.waitFor();
      const days = player.locator("[data-play-days] button");
      assert.equal(await days.count(), 8, "Seven days from one afternoon to another touch eight dates");
      assert.equal(await days.first().getAttribute("data-part-day"), "");
      assert.match(await days.first().getAttribute("aria-label"), /, from 15:30, /);
      const inBars = (await days.evaluateAll(bars => bars.map(bar => Number(/([\d,]+) hotspots$/.exec(bar.getAttribute("aria-label"))[1].replaceAll(",", "")))))
        .reduce((sum, bar) => sum + bar, 0);
      let inFile = 0;
      for await (const _ of deserialize(new Uint8Array(await readFile(new URL("./fixtures/hotspots-7d.fgb", import.meta.url))))) inFile++;
      assert.equal(inBars, inFile, "The bars add up to every hotspot of the seven days");
      await button("Pause").press("Enter");
      await days.last().press("Enter");
      assert.match(await player.locator("[data-play-words]").innerText(), /^\d[\d,]* on \d+ \w+ \d{4} so far$/);
      assert.match(await legend.innerText(), /This day\s+The day before/);
      await axe(page, "map week", "[data-stage]");
      if (captures) await page.screenshot({ path: join(captures, "week.png") });
      await player.getByRole("button", { name: "Close" }).press("Enter");
      assert.match(await legend.innerText(), /Last 24 hours/);
      await button("Play the week").press("Enter");
      await player.waitFor();
      await button("24 hours").press("Enter");
      assert.equal(await page.locator("[data-week]").isVisible(), false, "Only the week can be played");

      await button("Near me").press("Enter");
      await page.getByText("Your browser did not share your location.").waitFor();
      await page.context().grantPermissions(["geolocation"]);
      await button("Near me").press("Enter");
      const near = page.locator("[data-near]");
      await near.waitFor();
      assert.match(await near.innerText(), /You are in Synthetic Territory 99/);
      assert.match(await near.innerText(), /Nearest possible fire in forest or tree cover\s*\d+ km [a-z-]+, seen 2 hours ago/);
      assert.doesNotMatch(page.url(), /22\.6|78\.5/, "The address never holds the location");
      assert.match(await legend.innerText(), /^You$/m);
      await axe(page, "map near me");
      if (captures) await page.screenshot({ path: join(captures, "near.png") });
      await near.getByRole("button").press("Enter");
      await page.getByRole("heading", { name: "Possible fire in Demo District" }).waitFor();
      await page.goto(url + "#place=9999");
      await page.getByRole("heading", { name: "Demo District", level: 2 }).waitFor();
      assert.equal(await near.isVisible(), false, "Only the place the person is in names the nearest fire");
      await button("Save place: Demo District").press("Enter");
      await button("Saved: Demo District. Remove from My places").waitFor();
      await page.locator("[data-navigation] [data-back]").press("Enter");
      await page.getByRole("heading", { name: "Demo State", level: 2 }).waitFor();
      await page.locator("[data-navigation] [data-back]").press("Enter");
      const mine = page.locator("[data-mine]");
      await page.getByRole("tab", { name: "My places" }).press("Enter");
      await page.getByRole("tabpanel", { name: "My places" }).getByRole("button", { name: /^Demo District/ }).waitFor();
      assert.equal(await page.evaluate(() => localStorage.getItem("fimra-my-places")), '["999-9999"]', "Only the codes of the place are kept");
      await page.context().setGeolocation({ longitude: 0, latitude: 51 });
      await button("Near me").press("Enter");
      await page.getByText("You seem to be outside India. This map covers India only.").waitFor();

      await page.goto(url + routes.states);
      const saved = mine.getByRole("link", { name: /^Demo District/ });
      await saved.waitFor();
      assert.match(await saved.innerText(), /Demo State/);
      await axe(page, "my places");
      if (captures) await page.screenshot({ path: join(captures, "mine.png") });
      await mine.getByRole("button", { name: "Add a place" }).press("Enter");
      await page.getByRole("dialog", { name: "Search Open FIMRA" }).waitFor();
      // Closing gives the focus back a moment later, and would take the next key press.
      const search = page.locator("#site-search-dialog");
      await search.evaluate(dialog => dialog.addEventListener("close", () => { dialog.dataset.closed = ""; }, { once: true }));
      await page.keyboard.press("Escape");
      await page.locator("#site-search-dialog[data-closed]").waitFor({ state: "attached" });
      assert.match(await page.evaluate(() => document.activeElement.closest("button")?.textContent ?? ""), /Add a place/);
      await saved.press("Enter");
      await page.waitForURL(address => address.href.includes("demo-district"));
      await page.getByRole("button", { name: "Remove from My places: Demo District" }).press("Enter");
      await page.goto(url + routes.states);
      // Without a saved place there is only a button.
      const opener = page.getByRole("button", { name: "My places" });
      await opener.waitFor();
      assert.equal(await mine.isVisible(), false);
      await opener.press("Enter");
      await page.getByText("choose “Save to My places” to see it here first").waitFor();
      assert.equal(await mine.getByRole("heading").evaluate(node => node === document.activeElement), true);
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, close } = await open("", {}, mapReady);
      await page.route("**/*-fire-groups.json", route => route.fulfill({ status: 503 }));
      await page.route("**/fire-groups.json", route => route.fulfill({ status: 503 }));
      await page.reload();
      await page.getByText("Part of the map could not load. The numbers and lists still work.").waitFor();
      await page.locator("[data-count]").waitFor();
      await page.route("**/published/latest.json", route => route.fulfill({ status: 503 }));
      await page.reload();
      await page.getByText("Couldn’t load the hotspots.").waitFor();
      await page.unroute("**/published/latest.json");
      await page.getByRole("button", { name: "Try again" }).press("Enter");
      await page.locator("[data-count]").waitFor();
      await close();
    }

    {
      // The data host can refuse a few requests. The map asks again, and keeps what it has.
      const { page, close } = await open("", {}, mapReady);
      await page.waitForLoadState("networkidle");
      const asked = [];
      await page.route("**/*.pmtiles", route => {
        asked.push(route.request().url() + route.request().headers().range);
        return asked.length > 4 ? route.continue() : route.abort();
      });
      const zoom = async name => {
        await page.getByRole("button", { name, exact: true }).press("Enter");
        await new Promise(resolve => setTimeout(resolve, 3000));
        await page.waitForLoadState("networkidle");
      };
      await zoom("Zoom in");
      assert.ok(asked.length > 4 && new Set(asked).size < asked.length, "Refused parts are asked for again");
      assert.equal(await page.locator("[data-trouble]").isVisible(), false);
      const before = asked.length;
      await zoom("Zoom out");
      await zoom("Zoom in");
      assert.equal(asked.length, before, "Parts of the map are loaded once");
      await close();
    }

    {
      const { page, errors, close } = await open(state);
      const official = page.locator("[data-official]"), summary = official.locator("summary");
      await summary.waitFor();
      assert.match(await official.innerText(), /^Official pre-fire alert\s+Demo Forest Agency, until 20 Apr, 15:30 IST\s+Demo Forest Agency, until 20 Apr, 15:30 IST$/,
        "The agency and the end are in view, and the text opens");
      await summary.press("Enter");
      await official.getByText("Demo message about a high likelihood of forest fire.").waitFor();
      assert.deepEqual(await official.locator("blockquote p:first-child").allInnerTexts(),
        ["Demo message about a high likelihood of forest fire.", "Demo message for another district."], "An alert that has ended is not shown");
      assert.match(await official.innerText(), /This comes from a public agency, not from Open FIMRA\..*Issued by Demo Forest Agency on 13 Apr 2026, 15:30 IST\. In force until 20 Apr 2026, 15:30 IST\./s);
      assert.match(await official.getByRole("link", { name: "Read the official alert" }).first().getAttribute("href"), /^https:\/\/sachet\.ndma\.gov\.in\//);
      assert.equal(await page.locator("[data-forecast]").isVisible(), false, "A state is too large for one forecast");
      await page.goto(url + district);
      await summary.waitFor();
      await summary.press("Enter");
      await official.getByText("Demo message about a high likelihood of forest fire.").waitFor();
      assert.equal(await official.locator("article").count(), 1, "An alert for another district is left out");
      await page.goto(url + state);
      await summary.waitFor();
      await summary.press("Enter");
      assert.match(await official.locator("article").nth(1).innerText(), /On the map: 2 marked areas/);
      assert.equal(await official.getByRole("link", { name: "See it on the map" }).getAttribute("href"), "/?alert=100000002");
      await page.goto(url + district);
      await page.locator("[data-forecast] table").waitFor();
      assert.match(await page.locator("[data-forecast]").innerText(), /A forecast for the middle of the district\..*36 °C/s);
      assert.equal(await page.locator("[data-forecast-line]").isVisible(), true);
      await page.goto(url);
      const line = page.locator("[data-official-line]");
      await line.getByText("Official pre-fire alerts").waitFor();
      await page.locator("[data-stage][data-ready]").waitFor();
      const opened = page.locator("[data-alert-view]");
      assert.equal(await line.locator("b").innerText(), "2", "Count messages, including two for one state");
      await line.press("Enter");
      await page.locator("[data-alert-list] button").first().press("Enter");
      await opened.getByText("Demo message about a high likelihood of forest fire.").waitFor();
      assert.equal(await opened.getByText("On the map", { exact: true }).count(), 0, "This alert came without shapes");
      await page.goto(url + "?alert=100000002");
      await opened.getByText("Demo message for another district.").waitFor();
      await opened.getByText("2 marked areas", { exact: true }).waitFor();
      await page.locator("[data-legend]").getByText("Official pre-fire alert").waitFor();
      await page.waitForLoadState("networkidle");
      await axe(page, "official alert");
      if (captures) await page.screenshot({ path: join(captures, "alert.png") });
      assert.match(await opened.innerText(), /Issued by\s+Demo Forest Agency.*In force until\s+20 Apr 2026, 15:30 IST.*about the risk of fire, not about a fire that a satellite saw/s);
      // The two squares share an edge in the middle of the view.
      const map = await page.locator("[data-canvas]").boundingBox();
      const centre = [map.x + map.width / 2 - 10, map.y + map.height / 2];
      await opened.getByRole("button", { name: "Back to the map" }).press("Enter");
      await page.getByRole("heading", { name: "India", level: 2 }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("alert"), null);
      await page.goto(url + "?view=78.65,23.525,10");
      await page.locator("[data-stage][data-ready]").waitFor();
      await page.waitForLoadState("networkidle");
      // The map draws the shapes in a worker, after the last file.
      await new Promise(resolve => setTimeout(resolve, 1000));
      await page.mouse.click(...centre);
      await opened.getByText("Demo message for another district.").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("alert"), "100000002");
      const switchLayer = async () => {
        await page.getByRole("button", { name: "Layers" }).press("Enter");
        await page.getByRole("checkbox", { name: "Official alerts" }).press("Space");
        await page.keyboard.press("Escape");
      };
      await switchLayer();
      await page.getByRole("heading", { name: "India", level: 2 }).waitFor();
      assert.equal(await page.locator("[data-legend]").getByText("Official pre-fire alert").count(), 0);
      // The map takes the shapes away in a worker.
      await new Promise(resolve => setTimeout(resolve, 1000));
      await page.mouse.click(...centre);
      await page.waitForFunction(() => location.hash.startsWith("#place="));
      assert.equal(await opened.isVisible(), false, "A hidden alert does not open");
      await switchLayer();
      await page.locator("[data-navigation] [data-back]").press("Enter");
      if (new URL(page.url()).hash) await page.locator("[data-navigation] [data-back]").press("Enter");
      await page.getByRole("heading", { name: "India", level: 2 }).waitFor();
      await page.goto(url);
      await page.clock.setFixedTime(new Date("2026-04-21T00:00:00Z"));
      await page.reload();
      await page.locator("[data-stage][data-ready]").waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(await line.isVisible(), false, "An old copy of the page drops an alert when it ends");
      await page.clock.setFixedTime(new Date(fixtureTime));
      await page.goto(url);
      await line.click();
      await page.locator("[data-alert-list] button").first().click();
      await opened.getByRole("link", { name: "Open the Demo State page" }).click();
      await official.locator("blockquote").first().waitFor();

      for (const mode of ["", "&large=1"]) {
        // This small patch lies well inside the second alert polygon.
        await page.goto(url + "?view=78.665,23.537,13" + mode);
        await page.locator("[data-legend]").getByText("Official pre-fire alert").waitFor();
        await page.waitForLoadState("networkidle");
        const withAlert = await mapPatch(page, 24);
        await switchLayer();
        await page.waitForLoadState("networkidle");
        assert.deepEqual(await mapPatch(page, 24), withAlert, "The alert leaves the ground inside its edge unchanged");
      }
      assert.deepEqual(errors, []);
      await close();
    }

    await checkReflow({ open, paths: [""] });
  },
  async numbers({ open, url, axe, sizes, captures, webkit }) {
    const safari = await webkit.launch();
    try {
      for (const viewport of [sizes.desktop, sizes.phone, { width: 320, height: 700 }]) {
        const dark = viewport.width === 320;
        await checkStateRates({ open, url, axe, viewport, dark });
        await checkStateRates({ open: (path, options, ready) => open(path, options, ready, safari), url, axe, viewport, dark });
      }
      console.log("State rates passed in Chromium and WebKit at 1440, 390 and 320 px");
    } finally {
      await safari.close();
    }
    await checkPageRoutes({ open, axe, sizes, captures, paths: routes });
    await checkMapFacts({ open, url, mapReady, sizes });
    await checkLayout({ open, url, axe, mapReady, sizes, only: ["caution", "still"] });
    await checkMonths({ open, url, axe, mapReady, sizes });
    {
      const { page, errors, close } = await open(routes.states);
      const rows = page.locator("[data-ranked] tbody tr");
      const time = name => page.getByRole("button", { name, exact: true });
      const first = async () => (await rows.first().innerText()).replace(/\s+/g, " ").trim();
      await rows.first().waitFor();
      assert.equal(await rows.count(), 11, "Ten states, and the hotspots without a state");
      await page.getByRole("button", { name: "See all 36 states and territories" }).press("Enter");
      assert.equal(await rows.count(), 37);
      assert.equal(await rows.nth(10).getByRole("link").evaluate(row => row === document.activeElement), true);
      assert.equal(await time("24 hours").getAttribute("aria-pressed"), "true", "Places open on 24 hours");
      assert.equal(await first(), "Demo State 25 0");
      await time("7 days").press("Enter");
      assert.equal(await first(), "Demo State 80 0");
      const find = page.getByRole("searchbox", { name: "Find a state or district" });
      await find.fill("quiet");
      await page.waitForFunction(() => document.querySelectorAll("[data-ranked] tbody tr").length === 1);
      await find.fill("no such place");
      await page.getByText("No state or district matches.").waitFor();
      await find.fill("demo di");
      await rows.getByRole("link", { name: /^Demo District/ }).waitFor();
      await page.waitForFunction(() => /^Demo District\s*Demo State\s+\d+\s+0$/.test(document.querySelector("[data-ranked] tbody tr")?.innerText.trim()));
      await find.fill("demo s");
      await page.waitForFunction(() => document.querySelector("[data-ranked] tbody tr a")?.textContent === "Demo State");
      await rows.getByRole("link", { name: /^Demo State/ }).press("Enter");
      await page.waitForURL(url + state + "#7d");
      await page.getByRole("heading", { name: "Demo State", level: 1 }).waitFor();
      const count = page.locator("[data-count]");
      await count.waitFor();
      assert.equal(await count.innerText(), "80", "The chosen time follows the link");
      const above = page.locator("[data-back]");
      assert.match(await above.getAttribute("href"), /places\/#7d$/, "The link back keeps the chosen time");
      const steady = page.locator("[data-steady-line]");
      await steady.waitFor();
      await page.reload();
      await count.waitFor();
      assert.equal(await count.innerText(), "80", "A reload keeps the chosen time");
      await time("24 hours").click();
      assert.equal(await count.innerText(), "25");
      assert.match(await above.getAttribute("href"), /places\/$/);
      assert.equal(await steady.isVisible(), false, "No steady heat in the last 24 hours");
      assert.equal(new URL(page.url()).hash, "");
      assert.equal(await page.locator("[data-other]").innerText(), "25");
      const map = page.getByRole("link", { name: "See on the map", exact: true });
      assert.equal(await map.getAttribute("href"), "/#place=999");
      await time("Season").click();
      assert.equal(await map.getAttribute("href"), "/?window=season#place=999");
      assert.equal(await page.locator("[data-map-picture], canvas").count(), 0);
      await time("24 hours").click();
      const comparison = page.locator("[data-comparison]");
      await comparison.waitFor();
      assert.equal(await comparison.innerText(), "11, against 17 on the same days last season.");
      const districts = page.locator("[data-districts] tbody tr");
      assert.equal(await districts.count(), 2);
      const row = async () => (await districts.first().innerText()).replace(/\s+/g, " ").trim();
      assert.equal(await row(), "Demo District 19 0", "Hotspots, then large possible fires");
      await time("Season").click();
      assert.match(await page.locator("[data-districts] thead").innerText(), /Large possible fires/, "The directory reaches back to November");
      await time("24 hours").click();
      // The bars have the same counts as a table.
      const daily = page.locator("[data-day-numbers]");
      await daily.getByText("See the numbers").press("Enter");
      const peak = /Most (\d+) on (\d+ \w+)/.exec(await page.locator("[data-peak]").innerText());
      assert.ok((await daily.locator("tbody tr").allInnerTexts()).some(text => text.startsWith(peak[2]) && text.replace(" so far", "").trim().endsWith(peak[1])),
        "The busiest day is in the table");
      assert.equal(await page.getByRole("button", { name: "See all 2 districts" }).count(), 0, "All districts already fit");
      await districts.getByRole("link", { name: /Demo District/ }).press("Enter");
      await page.getByRole("heading", { name: "Demo District", level: 1 }).waitFor();
      await page.locator("[data-observations]").waitFor();
      assert.equal(await page.locator("[data-districts]").isVisible(), false);
      await page.getByRole("link", { name: "Demo State" }).press("Enter");
      await page.getByRole("heading", { name: "Demo State", level: 1 }).waitFor();
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, errors, close } = await open(routes.season, { deviceScaleFactor: 2 });
      const number = async name => Number((await page.locator(`[data-${name}]`).first().innerText()).replace(/\D/g, ""));
      const total = await number("count");
      assert.equal(await page.locator("[data-change]").innerText(), "35% fewer hotspots");
      // The reader can add up why the two counts differ.
      const matched = Number(/^([\d,]+) now and/.exec(await page.locator("[data-matched]").innerText())[1].replace(",", ""));
      assert.equal(matched + await number("why"), total);
      const order = await page.locator("[data-season-board] h2").filter({ visible: true }).allInnerTexts();
      assert.deepEqual(order, ["Against last season", "Week by week", "Month by month", "Why numbers differ", "High months in each state"]);
      const weeks = page.locator("[data-weeks-section]");
      await weeks.getByText("See the numbers", { exact: true }).click();
      const weekly = weeks.getByRole("table");
      assert.equal(await weekly.getByRole("row").count(), 36, "The numbers cover the whole season");
      assert.equal(await weekly.getByRole("row").nth(1).getByRole("cell").last().innerText(), "—", "Weeks before the archive have no number");
      assert.match(await weekly.getByRole("row").nth(24).innerText(), / so far/, "A week that is not over is marked");
      const lines = () => weeks.locator("[data-weeks] > .weeks path").evaluateAll(paths => paths.map(path => path.getAttribute("d").split(/[ML]/).length - 1));
      assert.deepEqual(await lines(), [9, 23, 23]);
      await weeks.getByRole("button", { name: "Whole season" }).press("Enter");
      assert.deepEqual(await lines(), [21, 35, 23]);
      const spill = () => weeks.locator("[data-weeks] > .weeks > svg").evaluate(chart => [...chart.querySelectorAll("text")]
        .filter(text => text.getBoundingClientRect().right > chart.getBoundingClientRect().right + 1).map(text => text.textContent));
      for (const width of [1440, 1100, 900, 700, 500, 390]) {
        await page.setViewportSize({ width, height: 900 });
        assert.deepEqual(await spill(), [], `Every date fits at ${width}px`);
      }
      await page.setViewportSize(sizes.desktop);
      const chart = weeks.getByRole("img", { name: /each week, by season/ });
      await chart.hover({ position: { x: 300, y: 100 } });
      assert.match(await chart.innerText(), /Week from \d+ \w+\s*This season: \d/);
      const monthly = page.locator("[data-months]");
      await monthly.getByText("See the numbers", { exact: true }).click();
      const table = monthly.getByRole("table");
      assert.match(await table.innerText(), / so far/, "The current month is marked as unfinished");
      assert.equal(await table.getByRole("row").nth(1).getByRole("cell").last().innerText(), "—", "Months before the archive have no number");
      await page.getByRole("button", { name: "Other land", exact: true }).press("Enter");
      await page.getByRole("img", { name: /Hotspots on other land by month/ }).waitFor();
      const busiest = page.locator("[data-busiest]");
      await busiest.scrollIntoViewIfNeeded();
      await busiest.getByRole("heading", { name: "April" }).waitFor();
      assert.equal(await busiest.getByRole("button", { name: "Apr" }).getAttribute("aria-pressed"), "true", "Opens on the current month");
      assert.match(await busiest.innerText(), /From one past season, all land\./);
      assert.match(await busiest.innerText(), /Boundaries: Survey of India/);
      assert.equal(await busiest.locator("[data-month-count]").innerText(), "A high month for 2 states and territories");
      assert.equal(await busiest.locator("[data-month-states]").innerText(), "Demo State, Synthetic Territory 99");
      assert.match(await busiest.locator("[data-too-few]").innerText(), /^Too few hotspots to say for Quiet and Still Territory, /);
      await page.locator("[data-drawn] canvas").waitFor();
      const busy = await pixels(page);
      let downloads = 0;
      page.on("request", () => { downloads += 1; });
      await busiest.getByRole("button", { name: "Nov" }).press("Enter");
      await busiest.getByRole("heading", { name: "November" }).waitFor();
      assert.equal(await busiest.locator("[data-month-count]").innerText(), "A high month for no state");
      await page.waitForFunction(before => document.querySelector("[data-drawn] canvas").toDataURL() !== before, busy);
      await busiest.getByRole("button", { name: "Mar" }).press("Enter");
      await page.waitForFunction(before => document.querySelector("[data-drawn] canvas").toDataURL() === before, busy);
      assert.equal(downloads, 0, "Another month needs no download");
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, errors, close } = await open("fires/");
      const count = page.locator("[data-count]");
      assert.equal(await count.innerText(), "0");
      assert.ok(await page.getByText("No possible fires in this time and place. A low number never means there is no fire.").isVisible());
      await page.getByRole("button", { name: "Season", exact: true }).press("Enter");
      assert.equal(await count.innerText(), "2");
      const numbers = page.locator("[data-day-numbers]");
      await numbers.getByText("See the numbers").press("Enter");
      const daily = (await numbers.locator("tbody td:last-child").allInnerTexts()).reduce((sum, text) => sum + parseInt(text, 10), 0);
      assert.equal(daily, Number(await count.innerText()), "The daily table adds up to the fires in the chosen window");
      assert.equal(await page.locator("[data-by-day-title]").innerText(), "Last seen each day");
      assert.equal(await page.locator("[data-large]").innerText(), "1");
      const feed = page.locator("[data-follow]");
      const address = await feed.locator("code").innerText();
      assert.match(address, /\/published\/events\/changes\/summary\.atom$/);
      assert.equal(await page.locator("link[type='application/atom+xml']").getAttribute("href"), address);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await feed.getByRole("button", { name: "Copy the address" }).press("Enter");
      await feed.getByText("Address copied.").waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), address);
      assert.equal(await page.locator("[data-fire-rows] tbody tr").count(), 2);
      const find = page.getByRole("searchbox", { name: "Fire ID" });
      await find.fill(dossierIds.olderLarge.toLowerCase());
      await page.getByText("This fire is not in the time and place that you chose.").waitFor();
      assert.equal(await page.getByRole("link", { name: "Open its page" }).getAttribute("href"), "/" + fire("olderLarge"));
      await find.fill(dossierIds.large.toLowerCase());
      const rows = page.locator("[data-fire-rows] tbody tr");
      await page.waitForFunction(() => document.querySelectorAll("[data-fire-rows] tbody tr").length === 1);
      await rows.getByRole("link").press("Enter");
      await page.getByRole("heading", { name: "Possible fire in Example", level: 2 }).waitFor();
      await page.locator("[data-fire-board] [data-observations]").waitFor();
      await page.locator("[data-weather-section] summary").waitFor();
      await page.locator("[data-weather-section] summary").press("Enter");
      const ahead = page.locator("[data-forecast]");
      await ahead.locator("tr").first().waitFor();
      assert.deepEqual((await ahead.locator("tr").allInnerTexts()).map(row => row.trim().replace(/\s+/g, " ")), [
        "Day Today Wed, 15 Apr", "Highest temperature 36 °C 34 °C", "Lowest humidity 14% 22%",
        "Strongest wind 18 km/h from west gusts 31 km/h 12 km/h from east", "Rain None 1.4 mm"]);
      assert.match(await ahead.innerText(), /It does not say where a fire will spread\./);
      const tomorrow = page.locator("[data-forecast-line]");
      assert.equal(await tomorrow.innerText(), "Tomorrow: 34 °C, humidity 22%, wind 12 km/h, rain 1.4 mm");
      await tomorrow.press("Enter");
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Weather in the next days");
      await page.locator("[data-land-section] summary").press("Enter");
      const forest = page.locator("[data-forest]");
      await forest.getByText("Demo South").waitFor();
      assert.match((await forest.innerText()).replace(/\s+/g, " "),
        /Beat Demo South Range Lake Division Demo Hills Recorded forest area Yes .*can be in the next beat\. Forest names: demo register\./);
      await page.locator("[data-hospitals] summary").waitFor();
      await page.locator("[data-hospitals] summary").press("Enter");
      const hospitals = page.locator("[data-hospitals]");
      await hospitals.locator("li").first().waitFor();
      assert.deepEqual((await hospitals.locator("li").allInnerTexts()).map(row => row.trim().replace(/\s+/g, " ")), [
        "Demo Nagar District hospital 6 km south", "Demo Bazar Community health centre 21 km east", "Demo Hill Community health centre 38 km north"]);
      assert.match(await hospitals.innerText(), /call 112 first\..*a nearer hospital can be missing.*straight line/s);
      assert.match(await hospitals.getByRole("link", { name: /Demo Nagar/ }).getAttribute("href"), /22\.4000(,|%2C)78\.4000/);
      const pictures = page.locator("[data-pictures]");
      await pictures.locator("summary").waitFor();
      await pictures.locator("summary").press("Enter");
      const shown = () => pictures.locator("img").evaluateAll(images => Promise.all(images.map(image => image.decode()))
        .then(() => images.map(image => image.src)));
      await pictures.getByText("During · 13 Nov 2026").waitFor();
      assert.ok(await pictures.getByText("Before · 6 Nov 2026").isVisible());
      const natural = await shown();
      assert.equal(natural.length, 2);
      const slider = pictures.getByRole("slider", { name: "Compare the two pictures" });
      await slider.press("End");
      assert.equal(await pictures.locator("[data-compare]").evaluate(frame => frame.style.getPropertyValue("--at")), "100%");
      await pictures.getByRole("button", { name: "Heat and burnt land" }).press("Enter");
      assert.notDeepEqual(await shown(), natural);
      assert.ok(await pictures.getByText("Bright orange shows strong heat.").isVisible());
      await pictures.getByRole("button", { name: "After" }).press("Enter");
      await pictures.getByText("After · 20 Nov 2026").waitFor();
      assert.match(await pictures.innerText(), /It cannot prove what burned\..*Contains modified Copernicus Sentinel data 2026\./s);
      await axe(page, "fire with pictures of the area", "[data-pictures]");
      await page.route("**/imagery/*.json", async route => {
        const response = await route.fetch(), manifest = await response.json();
        delete manifest.crops.after;
        await route.fulfill({ response, json: manifest });
      });
      await page.clock.setFixedTime(new Date("2027-02-01T00:00:00Z"));
      await page.reload();
      await pictures.locator("summary").waitFor();
      await pictures.locator("summary").press("Enter");
      await pictures.getByText("There is no clear picture after the last sighting.").waitFor();
      await page.clock.setFixedTime(new Date("2026-11-25T00:00:00Z"));
      await page.reload();
      await pictures.locator("summary").waitFor();
      await pictures.locator("summary").press("Enter");
      await pictures.getByText("No clear picture after the last sighting yet. A picture satellite passes every few days").waitFor();
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, errors, close } = await open("methods/", {}, "main");
      assert.match(await page.locator("#tree-cover").textContent(), /Heat mostly on mapped cropland is counted under “On other land”/);
      assert.deepEqual(await page.getByRole("heading", { level: 2 }).allInnerTexts(),
        ["What you see", "What satellites can miss", "How it works", "More"], "The key and the limits come before the steps");
      const text = await page.locator("main").innerText();
      assert.match(text, /at least half of its pixel is tree cover, or lies on recorded forest\. Heat mostly on mapped cropland counts as other land, unless trees or heat in tree cover are close by\. Some points can still be heat on a field\./);
      assert.match(text, /on 26 December 2026, the map drew the 186 hotspots of the last 24 hours as 125 points/, "The example has its date");
      const feeds = page.locator("#fire-feed-methods");
      assert.equal(await feeds.getByRole("table").count(), 0, "Feed times load when the row opens");
      await feeds.locator("summary").press("Enter");
      await feeds.getByRole("table").waitFor();
      const noaa = feeds.getByRole("row").filter({ hasText: "NOAA VIIRS direct" });
      await noaa.getByText("Current", { exact: true }).waitFor();
      const disabled = feeds.getByRole("row").filter({ hasText: "Meteosat-9 SEVIRI" });
      await disabled.getByText("Not enabled", { exact: true }).waitFor();
      await page.goto(url + "methods/#limits");
      await page.goto(url + "methods/#detection-recurrence");
      assert.equal(await page.locator("#detection-recurrence").getAttribute("open"), "", "A link opens its row");
      await page.locator("[data-recurrence-methods]").getByText(fixtureRecurrenceLabel, { exact: true }).waitFor();
      await page.goto(url + "methods/#credits");
      const credit = page.locator("#credits [data-sentinel-credit]");
      await credit.filter({ hasText: /^Contains modified Copernicus Sentinel data 2025–2026\.$/ }).waitFor();
      assert.deepEqual(errors, []);
      await page.route("**/rights.json", route => route.fulfill({ status: 503 }));
      await page.reload();
      await credit.filter({ hasText: /^Copernicus Sentinel data\.$/ }).waitFor();
      await close();
    }

    {
      const { page, close } = await open("places/?place=missing-1");
      await page.getByText("We could not find this place.").waitFor();
      await page.evaluate(() => localStorage.clear());
      await page.route("**/published/latest.json", route => route.fulfill({ status: 503 }));
      await page.goto(url + state);
      await page.getByText("Couldn’t load the hotspots for this place.").waitFor();
      await page.unroute("**/published/latest.json");
      await page.getByRole("button", { name: "Retry" }).press("Enter");
      await page.locator("[data-count]").waitFor();
      await close();
    }

    {
      const { page, close } = await open(state, { viewport: sizes.phone, colorScheme: "light" });
      await page.keyboard.press("Tab");
      assert.equal(await page.locator(":focus").textContent(), "Skip to content");
      const menu = page.locator("header summary");
      await menu.press("Enter");
      await axe(page, "menu", "header");
      await page.locator("header").getByRole("button", { name: "Light or dark" }).press("Enter");
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
      await page.keyboard.press("Escape");
      assert.equal(await menu.evaluate(item => item === document.activeElement), true);
      await page.reload();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark", "The chosen theme is kept");
      await page.keyboard.press("/");
      await page.getByRole("dialog", { name: "Search Open FIMRA" }).waitFor();
      await close();
    }

    await checkReflow({ open, paths: Object.values(routes) });
  },
  async fires({ open, url, axe, sizes, captures }) {
    await checkFirePage({ open, url, axe, sizes });
    await checkPageRoutes({ open, axe, sizes, captures, paths: fireRoutes });
    {
      // Choose the two made-up marks from their centres without leaving the home page.
      for (const [mode, at, id] of [
        ["", "78.3825,22.4605", dossierIds.tracked],
        ["&large=1", "77.18,22.19", dossierIds.large],
      ]) {
        const { page, close } = await open(`?window=${mode ? "season" : "7d"}&view=${at},8.5${mode}`, {}, "[data-stage][data-ready]");
        await page.locator(mode ? "[data-large-count]" : "[data-summary]").waitFor();
        await page.waitForLoadState("networkidle");
        const assets = await page.evaluate(() => performance.getEntriesByType("resource").map(item => new URL(item.name).pathname));
        assert.ok(!assets.some(path => /\/fire-panel\/|\/events\/.+\/summary\.json$|\/fire\.[^/]+\.(?:css|js)$/.test(path)),
          "The map leaves individual fire code, styles and records unloaded");
        assert.equal(await page.locator("[data-fire-panel-style]").count(), 0);
        const first = new URL(page.url());
        const box = await page.locator("[data-canvas]").boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForURL(target => target.searchParams.get("fire") === id);
        await page.locator("[data-fire-board] [data-headline]").waitFor();
        assert.equal(await page.locator("[data-fire-panel-style]").count(), 1);
        const title = page.locator("[data-fire-board] [data-panel-title]");
        assert.equal(await title.evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle === "none"), true);
        await page.evaluate(() => { window.sameMap = true; });
        await page.locator("[data-fire-back]").press("Enter");
        await page.waitForURL(target => {
          const view = (target.searchParams.get("view") ?? "").split(",").map(Number);
          const before = first.searchParams.get("view").split(",").map(Number);
          return !target.searchParams.has("fire") && view.length === 3 &&
            view.every((value, i) => Math.abs(value - before[i]) <= .01) &&
            target.searchParams.get("large") === first.searchParams.get("large") &&
            target.searchParams.get("window") === first.searchParams.get("window");
        });
        await page.goForward();
        await page.locator("[data-fire-board] [data-headline]").waitFor();
        assert.ok(await page.evaluate(() => window.sameMap), "Map selection and history stay in the same document");
        await close();
      }

      const { page, close } = await open("?window=7d#place=999-9999", {}, "[data-stage][data-ready]");
      await page.route("**/*-directory.json", async route => {
        const json = await (await route.fetch()).json();
        const large = json.items.find(item => item.id === dossierIds.large);
        Object.assign(large, { district_name: "Demo District", last_seen: "2026-11-18T08:23:00Z" });
        await route.fulfill({ json });
      });
      let release;
      const hold = new Promise(resolve => { release = resolve; });
      const seen = page.waitForRequest(`**/${dossierIds.tracked}/summary.json`);
      await page.route(`**/${dossierIds.tracked}/summary.json`, async route => {
        await hold;
        await route.continue();
      });
      try {
        const hotspot = page.locator("[data-ranking] [data-rows] button").first();
        await hotspot.click();
        await seen;
        await page.locator('[data-panel="fire"] [data-async="loading"]').waitFor();
        await page.locator("[data-fire-back]").press("Enter");
        await hotspot.and(page.locator(":focus")).waitFor();
        await page.getByRole("button", { name: "Large fires", exact: true }).press("Enter");
        const large = page.locator("[data-large-panel] [data-fire-rows] button").first();
        await large.click();
        await page.waitForURL(target => target.searchParams.get("fire") === dossierIds.large);
        await page.locator("[data-fire-board] [data-headline]").waitFor();
        release();
        await page.waitForLoadState("networkidle");
        await page.locator("[data-fire-board] summary").filter({ hasText: /^All details/ }).press("Enter");
        await page.getByText("Times, size and fire ID", { exact: true }).press("Enter");
        assert.match(await page.locator("[data-fire-board] [data-facts]").innerText(), new RegExp(dossierIds.large));
        await page.goBack();
        await large.and(page.locator(":focus")).waitFor();
      } finally {
        release();
        await close();
      }

      const fallback = await open("fires/#season", {}, "[data-fire-list]");
      try {
        for (const old of [
          `fires/?id=${dossierIds.large}`,
          `map/?window=7d&fire=${dossierIds.large}#place=999-9999`,
          `large-fires/?window=7d&fire=${dossierIds.large}`,
        ]) {
          await fallback.page.evaluate(path => location.assign(path), url + old);
          await fallback.page.waitForURL(target => target.pathname === "/" && target.searchParams.get("fire") === dossierIds.large);
          await fallback.page.locator("[data-fire-board] [data-headline]").waitFor();
          await fallback.page.goBack();
          await fallback.page.waitForURL(url + "fires/#season");
          await fallback.page.locator("[data-fire-list]").waitFor();
        }
        await fallback.page.addInitScript(() => {
          const getContext = HTMLCanvasElement.prototype.getContext;
          HTMLCanvasElement.prototype.getContext = function (type, ...args) {
            return type.startsWith("webgl") ? null : getContext.call(this, type, ...args);
          };
        });
        await fallback.page.goto(url + fire("large"));
        await fallback.page.getByText("The map could not start. The numbers and lists still work.").waitFor();
        await fallback.page.locator("[data-fire-board] [data-headline]").waitFor();
        await fallback.page.getByRole("link", { name: "See the numbers", exact: true }).waitFor();
      } finally { await fallback.close(); }
    }

    {
      const { page, close } = await open(fire("large"));
      const picture = page.locator("[data-satellite]"), credit = page.locator("[data-credit-line]");
      const days = { nasa: [], microsoft: [] };
      await pictureServices(page, days, url);
      const select = name => picture.getByRole("radio", { name, exact: true }).press("Space");
      const day = text => picture.locator("time").filter({ hasText: text }).waitFor();
      await picture.waitFor();
      await page.waitForLoadState("networkidle");
      const map = await mapPatch(page, 48);
      await select("Latest");
      await picture.getByText("No clear picture found for this area.").waitFor();
      await credit.getByText(/Tree cover: ESA WorldCover 2021/).waitFor();
      days.nasa = ["2026-11-09"];
      await page.reload();
      await day("9 Nov 2026");
      await picture.getByText("Not live. It cannot prove what burned.").waitFor();
      await picture.getByText("No clear sharper picture here.").waitFor();
      assert.match(await credit.innerText(), /Picture: NASA GIBS/);
      assert.notDeepEqual(await mapPatch(page, 48), map);
      days.microsoft = ["2026-11-10"];
      await page.reload();
      await day("10 Nov 2026");
      assert.match(await credit.innerText(), /Copernicus Sentinel data 2026.*through Microsoft/);
      await picture.locator("[data-working]").waitFor({ state: "hidden" });
      assert.equal(await picture.locator("[data-working]").count(), 0);
      await axe(page, "fire with a satellite picture", "[data-stage]");
      days.esri = 20250821;
      await select("Detailed");
      await day("21 Aug 2025");
      await picture.getByText("Not a recent picture. It does not show new fires.").waitFor();
      assert.match(await credit.innerText(), /Powered by Esri · Picture: Esri, Vantor/);
      assert.doesNotMatch(await credit.innerText(), /Microsoft/);
      await axe(page, "fire with a detailed picture", "[data-stage]");
      days.esriDown = true;
      await page.reload();
      await day("10 Nov 2026");
      await picture.getByText("Detailed picture not available now.", { exact: false }).waitFor();
      await select("Map");
      await credit.getByText(/Tree cover: ESA WorldCover 2021/).waitFor();
      await page.waitForLoadState("networkidle");
      assert.deepEqual(await mapPatch(page, 48), map);
      await page.route("**/basemap/india/latest.json", route => route.fulfill({ status: 503 }));
      await page.reload();
      await credit.getByText(/Tree cover: ESA WorldCover 2021/).waitFor();
      await page.locator(mapReady).waitFor();
      assert.ok(await page.locator("[data-canvas] canvas").isVisible(), "The kept list of files still draws the shared map");
      await page.evaluate(() => localStorage.removeItem("fimra-india-map"));
      await page.reload();
      await page.locator("[data-fire-board] [data-headline]").waitFor();
      await page.locator("[data-canvas] canvas").first().waitFor();
      assert.equal(await page.locator("[data-canvas] canvas").count(), 1, "An unavailable backdrop does not create a second map");
      await page.goto("about:blank");
      const mapRequests = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (/basemap\/india|maplibre|\.pmtiles$/i.test(path)) mapRequests.push(path);
      });
      await page.goto(url + state);
      await page.locator("[data-count]").getByText("25", { exact: true }).waitFor();
      await page.locator("[data-districts] tbody a").first().waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator("canvas").count(), 0);
      assert.deepEqual(mapRequests, [], "A numbers page works without asking for the broken backdrop");
      await close();
    }

    {
      const { page, errors, close } = await open("large-fires/", {}, mapReady);
      const button = name => page.getByRole("button", { name, exact: true });
      const season = page.getByRole("combobox", { name: "Season" });
      const count = page.locator("[data-large-count]");
      await count.waitFor();
      assert.equal(await count.innerText(), "1");
      assert.equal(await page.locator("[data-large-unit]").innerText(), "large possible fire last seen this season");
      assert.equal(await page.locator("header").getByRole("link", { name: "Map" }).getAttribute("aria-current"), "page");
      await axe(page, "large fires");
      if (captures) await page.screenshot({ path: join(captures, "large.png") });
      await season.selectOption({ label: "2024–25" });
      await page.locator("[data-large-unit]").getByText("large possible fire last seen in 2024–25").waitFor();
      assert.equal(await page.locator("[data-recent]").innerText(), "", "A past season has no recent fires");
      await button("Filters").press("Enter");
      await page.getByRole("combobox", { name: "State" }).selectOption({ label: "Demo State" });
      await page.waitForFunction(() => document.querySelector("[data-large-count]").textContent === "0");
      assert.equal(new URL(page.url()).searchParams.get("season"), "2024");
      assert.equal(new URL(page.url()).hash, "#place=999");
      await page.reload();
      await count.waitFor();
      assert.equal(await count.innerText(), "0", "A reload keeps the season and the state");
      await page.locator("[data-navigation] [data-back]").press("Enter");
      await page.locator("[data-fire-rows]").getByRole("button", { name: /^Example/ }).press("Enter");
      await page.getByRole("heading", { name: "Possible fire in Example" }).waitFor();
      await page.locator("[data-fire-board] [data-headline]").getByText("Last seen 8 Jan 2025").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("fire"), dossierIds.olderLarge);
      await axe(page, "large fire chosen");
      await page.locator("[data-fire-back]").press("Enter");
      await count.waitFor();
      await page.goForward();
      await page.getByRole("heading", { name: "Possible fire in Example" }).waitFor();
      assert.deepEqual(errors, []);
      await page.route("**/published/events/latest.json", route => route.fulfill({ status: 503 }));
      await page.reload();
      await page.getByText("Couldn’t load this fire.").waitFor();
      await page.unroute("**/published/events/latest.json");
      await page.locator('[data-panel="fire"]').getByRole("button", { name: "Retry" }).press("Enter");
      await page.getByRole("heading", { name: "Possible fire in Example" }).waitFor();
      await page.goto(url + `large-fires/?fire=${dossierIds.olderLarge}&season=2024&state=999&district=9999`);
      await page.locator("[data-fire-board] [data-headline]").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("fire"), dossierIds.olderLarge);
      assert.equal(new URL(page.url()).hash, "#place=999-9999");
      await page.goto(url + "?large=1&window=7d");
      // The button is in the page, hidden, before the map is ready. A press on it then does nothing.
      await page.locator("[data-play-open]:enabled").filter({ visible: true }).press("Enter");
      await page.getByRole("group", { name: "The last 7 days" }).waitFor();
      assert.match(await page.locator("[data-play-subject]").innerText(), /Large possible fires/);
      await button("Close").filter({ visible: true }).press("Enter");
      await close();
    }

    {
      const { page, errors, close } = await open(`large-fires/?window=7d&fire=${dossierIds.large}`,
        { viewport: sizes.phone, colorScheme: "dark" }, mapReady);
      await page.locator("[data-fire-board] [data-headline]").waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator("[data-canvas] canvas").count(), 1);
      assert.equal(await page.getByRole("group", { name: "Satellite pass" }).isVisible(), true);
      const strips = await page.locator("[data-canvas], [data-satellite], [data-fire-steps], [data-fire-key-summary], [data-fire-board] [data-panel-title]").evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect().top));
      assert.deepEqual(strips, strips.toSorted((a, b) => a - b), "The controls and key are docked below the phone map");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      assert.deepEqual(errors, []);
      await close();
    }

    {
      const { page, close } = await open("", {}, mapReady);
      const days = { nasa: ["2026-04-13"], microsoft: ["2026-04-14", "2026-04-12", "2026-04-08"], cloudy: "2026-04-14" };
      const seen = await pictureServices(page, days, url);
      const view = zoom => page.goto(url + `?view=78.65,23.525,${zoom}&background=satellite`);
      const control = page.locator("[data-satellite]"), credit = page.locator("[data-credit-line]");
      const day = text => control.locator("time").filter({ hasText: text }).waitFor();
      const still = () => control.locator("[data-satellite-status]").waitFor({ state: "hidden" });
      await view(10);
      await day("13 Apr 2026");
      await still();
      assert.equal(seen.microsoft, 0, "Microsoft is asked only close in");
      assert.doesNotMatch(await credit.innerText(), /Microsoft/);
      await view(12);
      await day("12 Apr 2026");
      assert.ok(seen.lists > 1, "A refused list is asked for again");
      await control.locator("[data-working]").getByText("Loading a sharper picture.").waitFor();
      if (captures) await page.screenshot({ path: join(captures, "map-sharp-loading.png") });
      await still();
      assert.ok(seen.busy > 1, "A refused tile is asked for again");
      assert.ok(seen.most <= 6, `${seen.most} tiles at once`);
      assert.match(await credit.innerText(), /NASA GIBS.*Copernicus Sentinel data 2026 \(10 m\), through Microsoft/s);
      assert.equal(await page.locator("[data-trouble]").isVisible(), false);
      await axe(page, "map with a sharp picture");
      if (captures) await page.screenshot({ path: join(captures, "map-sharp.png") });
      days.forgotten = `2026-04-08-${seen.names}`;
      const older = control.getByRole("button", { name: "Older picture" });
      await older.press("Enter");
      await day("8 Apr 2026");
      await still();
      assert.equal(await older.getAttribute("aria-disabled"), "true");
      await control.getByRole("button", { name: "Newer picture" }).press("Enter");
      await day("12 Apr 2026");
      await page.getByRole("button", { name: "Zoom out" }).press("Enter");
      await page.getByRole("button", { name: "Zoom out" }).press("Enter");
      await day("13 Apr 2026");
      assert.doesNotMatch(await credit.innerText(), /Microsoft/, "The picture from NASA is alone again");
      days.down = true;
      await view(12);
      await day("13 Apr 2026");
      await control.getByText("Sharper picture not available now.").waitFor();
      assert.equal(await control.locator("[data-working]").count(), 0, "Nothing is on its way any more");
      assert.doesNotMatch(await credit.innerText(), /Microsoft/, "The picture from NASA stays when Microsoft is down");
      const map = await page.locator("[data-canvas]").boundingBox();
      await page.mouse.click(map.x + map.width / 2 - 10, map.y + map.height / 2);
      await page.locator("[data-alert-view]").getByText("Demo message for another district.").waitFor();
      await control.getByRole("radio", { name: "Map" }).press("Space");
      await control.locator("[data-satellite-details]").waitFor({ state: "hidden" });
      await close();
    }

    {
      const { page, close } = await open("", {}, mapReady);
      const days = { nasa: ["2026-04-13"], microsoft: ["2026-04-12"], esri: 20180101 };
      const seen = await pictureServices(page, days, url);
      const control = page.locator("[data-satellite]"), credit = page.locator("[data-credit-line]");
      const view = () => page.goto(url + "?view=78.65,23.525,15&background=detailed");
      const zoom = () => Number(new URL(page.url()).searchParams.get("view").split(",")[2]);
      const day = text => control.locator("time").filter({ hasText: text }).waitFor();
      await view();
      await day(/^2018$/);
      await control.getByText("Not a recent picture. It does not show new fires.").waitFor();
      await control.locator("[data-satellite-status]").waitFor({ state: "hidden" });
      // The status line is also hidden just before the first request leaves.
      for (let tries = 0; !seen.esri && tries < 100; tries++) await page.waitForTimeout(100);
      assert.ok(seen.esri > 0, "The chosen picture is asked for");
      assert.ok(!seen.microsoft, "No other picture is asked for");
      assert.equal(zoom(), 15, "The map goes further in with a picture");
      assert.equal(await control.getByRole("button", { name: "Older picture" }).isVisible(), false);
      assert.match(await credit.innerText(), /Powered by Esri/);
      const [key, line] = await Promise.all([page.locator(".legend").first().boundingBox(), credit.boundingBox()]);
      assert.ok(line.y >= key.y + key.height || line.x >= key.x + key.width, "The credit leaves the key free");
      await axe(page, "map with a detailed picture");
      if (captures) await page.screenshot({ path: join(captures, "map-detailed.png") });
      await page.setViewportSize({ width: 1100, height: 700 });
      const [choices, tools] = await Promise.all([control.boundingBox(), page.locator(".corner").first().boundingBox()]);
      assert.ok(choices.x + choices.width <= tools.x, "The choice of picture leaves the buttons free");
      await page.getByRole("button", { name: "Show all of India" }).press("Enter");
      await credit.filter({ hasText: "Tree cover: ESA WorldCover 2021" }).waitFor();
      assert.doesNotMatch(await credit.innerText(), /Esri/, "The whole country shows the drawn map with its own lines");
      await page.goto(url + "?view=78.65,23.525,9.5&background=detailed");
      await control.getByText("Zoom in for more detail.").waitFor();
      await day("Date not known");
      await view();
      await day(/^2018$/);
      await control.getByRole("radio", { name: "Latest" }).press("Space");
      await day("12 Apr 2026");
      assert.equal(zoom(), 15, "The view stays, so both pictures can be compared");
      assert.doesNotMatch(await credit.innerText(), /Esri/);
      await control.getByRole("radio", { name: "Map" }).press("Space");
      await page.waitForFunction(() => new URL(location.href).searchParams.get("view")?.endsWith(",13.00"));
      days.esriDown = true;
      const before = seen.esri;
      await view();
      await day("12 Apr 2026");
      await control.getByText("Detailed picture not available now. This is the latest one.").waitFor();
      assert.equal(seen.esri, before, "No picture is asked for when Esri refuses the key");
      await close();
    }

    await checkReflow({ open, paths: [...Object.values(fireRoutes), "large-fires/"] });
    await checkLayout({ open, url, axe, mapReady, sizes, only: ["severalFires", "sharing", "sheet", "layers", "key", "tvParts", "again"] });
  },
};

export async function checkLive({ browser, webkit, axe, sizes, group }) {
  const captures = process.env.SITE_LOOK_CAPTURES;
  if (captures) await mkdir(captures, { recursive: true });
  try {
    await withSite({ browser, sizes }, false, site => checks[group]({ ...site, axe, sizes, captures, webkit }));
  } catch (error) {
    // A slow machine can fail where others pass. Say what the open pages show.
    for (const page of browser.contexts().flatMap(context => context.pages())) {
      const shown = await Promise.race([page.evaluate(() => ({ focus: document.activeElement?.outerHTML.slice(0, 160), dialogs: [...document.querySelectorAll("dialog[open]")].map(dialog => dialog.id),
        text: document.querySelector("main")?.innerText.slice(0, 600) })), new Promise(done => setTimeout(done, 5_000, "no answer"))]).catch(String);
      console.error("Open page:", page.url(), shown);
    }
    throw error;
  }
}
