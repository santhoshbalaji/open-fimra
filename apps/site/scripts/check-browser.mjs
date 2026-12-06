import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { axe } from "./check-atlas-layout.mjs";
import { chromium } from "playwright";
import { dossierIds } from "./dossier-fixture.mjs";
import { checkDossier } from "./check-dossier.mjs";
import { checkFireMap, checkPagesNotice, checkPublicNotice } from "./check-fire-map.mjs";
import { fixtureRecurrenceLabel } from "./fire-map-fixture.mjs";
import { serveDist } from "./serve-dist.mjs";

const { server, url } = await serveDist({ base: process.env.SITE_BASE ?? "/open-fimra/" });
const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
const captures = process.env.SITE_CAPTURES;
const referenceCaptures = process.env.SITE_REFERENCE_CAPTURES;
const illustrationCaptures = process.env.SITE_ILLUSTRATION_CAPTURES;
const routes = {
  home: "", map: "map/", agency: "agency/", "agency-deploy": "agency/deploy/",
  "agency-integrate": "agency/integrate/", methods: "methods/", data: "data/", design: "design/",
  places: "places/", season: "season/",
  privacy: "privacy/", terms: "terms/", missing: "404.html",
};
const legacyAnchors = ["opening", "scale", "space", "live", "journey", "fire-sources", "roles", "handoffs",
  "product", "deploy", "open-source", "involved", "footer"];
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
if (captures) await mkdir(captures, { recursive: true });
if (referenceCaptures) await mkdir(referenceCaptures, { recursive: true });
if (illustrationCaptures) await mkdir(illustrationCaptures, { recursive: true });

async function load(page, destination = url) {
  const response = await page.goto(destination);
  assert.equal(response?.status(), 200);
  await page.evaluate(() => document.fonts.ready);
}

async function transfers(page) {
  return page.evaluate(() => {
    const resources = [
      ...performance.getEntriesByType("navigation"),
      ...performance.getEntriesByType("resource"),
    ];
    return resources.reduce((sum, entry) => sum + entry.transferSize, 0);
  });
}

function collectProblems(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("response", response => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  page.on("request", request => {
    if (!request.url().startsWith(url) && !request.url().startsWith("blob:")) errors.push(request.url());
  });
  return errors;
}

const sceneRequest = /\/(?:satellite-scene|three)[.\-].*\.js$|\/illustration\/earth-.*\.webp$/i;

function sceneTransfers(page) {
  return page.evaluate(pattern => performance.getEntriesByType("resource")
    .map(entry => new URL(entry.name).pathname)
    .filter(pathname => new RegExp(pattern).test(pathname)), sceneRequest.source);
}

async function captureIllustration(target, filename) {
  await target.scrollIntoViewIfNeeded();
  await target.evaluate(async element => {
    await document.fonts.ready;
    await Promise.all([...element.querySelectorAll("img")].filter(image => image.getClientRects().length).map(async image => {
      image.loading = "eager";
      await image.decode();
    }));
  });
  await target.screenshot({ path: join(illustrationCaptures, filename) });
}

async function checkIllustrations(page, size, colorScheme) {
  const section = page.getByRole("region", { name: "Illustration", exact: true });
  await axe(page, `illustrations ${size} ${colorScheme}`, "section[aria-labelledby=illustration]");
  assert.equal(await section.getByRole("button", { name: "Play pass" }).isVisible(), false);
  assert.equal(await section.locator("canvas").count(), 0);
  assert.deepEqual(await sceneTransfers(page), []);
  assert.equal(await section.evaluate(element => element.getAnimations({ subtree: true }).length), 0);

  const orbit = section.getByRole("tablist", { name: "Satellite pass steps" });
  const terrain = section.getByRole("tablist", { name: "Tree-cover check steps" });
  const stepSets = [
    [orbit, "1. Approach", "2. Scan", "3. Detect", "pass"],
    [terrain, "1. Footprint", "2. Tree-cover share", "3. Publish", "terrain"],
  ];
  for (const [tabs, first, second, third, prefix] of stepSets) {
    await tabs.getByRole("tab", { name: first }).focus();
    for (const [key, name, step] of [
      ["Home", first, 1], ["ArrowRight", second, 2], ["End", third, 3],
    ]) {
      await page.keyboard.press(key);
      const tab = tabs.getByRole("tab", { name });
      assert.equal(await tab.getAttribute("aria-selected"), "true");
      assert.equal(await page.locator(":focus").textContent(), name);
      const panel = page.getByRole("tabpanel", { name });
      assert.ok(await panel.isVisible());
      if (illustrationCaptures && size === "desktop") {
        await captureIllustration(panel, `${prefix}-step-${step}-${colorScheme}.png`);
      }
    }
    await page.keyboard.press("Home");
  }

  const hero = section.locator('[data-capture="hero"] img');
  await hero.scrollIntoViewIfNeeded();
  await hero.evaluate(img => img.decode());
  assert.match(await hero.evaluate(img => img.currentSrc), new RegExp(`hero-${colorScheme}-`));
  const menuToggle = page.locator(".mobile-menu summary");
  if (size === "phone") await menuToggle.click();
  const theme = page.getByRole("combobox", { name: "Colour theme" });
  const opposite = colorScheme === "light" ? "dark" : "light";
  await theme.selectOption(opposite);
  await page.waitForFunction(expected => document.querySelector('[data-capture="hero"] img').currentSrc.includes(expected),
    `hero-${opposite}-`);
  await theme.selectOption("system");
  if (size === "phone") await menuToggle.click();
  await page.waitForFunction(expected => document.querySelector('[data-capture="hero"] img').currentSrc.includes(expected),
    `hero-${colorScheme}-`);

  if (illustrationCaptures) {
    if (size === "desktop") {
      for (const card of await section.locator("[data-capture]").all()) {
        await captureIllustration(card, `${await card.getAttribute("data-capture")}-${colorScheme}.png`);
      }
    }
    await captureIllustration(section, `illustration-${size}-${colorScheme}.png`);
  }
}

async function checkSatellitePlayback() {
  for (const colorScheme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: sizes.phone, deviceScaleFactor: 2, colorScheme });
    const requested = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (sceneRequest.test(path)) requested.push(path);
    });
    const errors = collectProblems(page);
    await load(page, url + "methods/");
    await page.waitForLoadState("networkidle");
    const initial = await transfers(page);
    assert.ok(initial > 0 && initial <= 250_000, `methods phone 2x ${colorScheme} uses ${initial} bytes`);
    console.log(`methods phone 2x ${colorScheme}: ${initial} bytes first view`);
    await page.locator("#pass > summary").press("Enter");
    const pass = page.locator("[data-satellite-pass]");
    const play = pass.getByRole("button", { name: "Play pass", exact: true });
    const canvas = pass.locator("canvas");
    await play.focus();
    await play.scrollIntoViewIfNeeded();
    await page.waitForLoadState("networkidle");
    assert.deepEqual(requested, []);
    // Software rendering may take longer than the entire pass on a busy machine.
    const start = new Date("2026-04-14T10:00:00Z");
    await page.clock.install({ time: start });
    await page.clock.pauseAt(new Date(start.getTime() + 1000));
    if (illustrationCaptures) await captureIllustration(pass, `pass-before-play-${colorScheme}.png`);
    await page.keyboard.press("Enter");
    await canvas.waitFor();
    assert.ok(requested.some(pathname => pathname.includes("satellite-scene")));
    assert.ok(requested.some(pathname => pathname.endsWith(`earth-${colorScheme}.webp`)));
    await pass.getByRole("button", { name: "Pause pass" }).waitFor();
    if (illustrationCaptures) {
      // A frame midway through playback shows the scan lines and the newly visible hotspots.
      await page.clock.fastForward(5100);
      await captureIllustration(pass, `pass-after-play-${colorScheme}.png`);
    }
    await page.keyboard.press("Space");
    assert.equal(await page.locator(":focus").textContent(), "Resume pass");
    assert.equal(await pass.getAttribute("data-playing"), null);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator(":focus").textContent(), "Pause pass");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(":focus").innerText(), "Stop");
    await page.keyboard.press("Enter");
    assert.equal(await canvas.count(), 0);
    assert.ok(await play.isVisible());
    assert.equal(await page.locator(":focus").textContent(), "Play pass");
    await page.keyboard.press("Enter");
    await canvas.waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await canvas.waitFor({ state: "detached" });
    assert.equal(await play.isVisible(), false);
    assert.ok(await pass.getByRole("tablist", { name: "Satellite pass steps" }).isVisible());
    assert.equal(await pass.evaluate(element => element.getAnimations({ subtree: true }).length), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("Satellite pass keyboard playback, deferred Three.js and reduced motion passed");
}

async function checkDesign(page, size, colorScheme) {
  const charts = page.locator(".data-specimen");
  assert.ok(await charts.getByText("1,90,010", { exact: true }).isVisible());
  assert.ok(await charts.getByRole("figure", { name: "Season comparison since 2024", exact: true }).isVisible());
  const tables = charts.getByText("View data table", { exact: true });
  assert.equal(await tables.count(), 5);
  for (const summary of await tables.all()) await summary.press("Enter");
  assert.equal(await charts.getByRole("table").count(), 5);
  await axe(page, `chart tables ${size} ${colorScheme}`, ".data-specimen");
  for (const summary of await tables.all()) await summary.press("Enter");
  await checkIllustrations(page, size, colorScheme);
  const tabs = page.getByRole("tablist", { name: "Observation format" });
  await tabs.getByRole("tab", { name: "Summary" }).focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator(":focus").innerText(), "Record");
  assert.equal(await tabs.getByRole("tab", { name: "Record" }).getAttribute("aria-selected"), "true");
  assert.equal(await page.getByRole("region", { name: "Controls and motion" }).getByRole("tabpanel").count(), 1);
  await page.keyboard.press("Tab");
  assert.match(await page.locator(":focus").innerText(), /Sample fp-01/);
  await tabs.getByRole("tab", { name: "Record" }).focus();
  await page.keyboard.press("Home");
  assert.equal(await page.locator(":focus").innerText(), "Summary");

  const view = page.getByRole("group", { name: "View" });
  await view.getByRole("radio", { name: "Map" }).focus();
  const segmentFocus = await view.getByRole("radio", { name: "Map" }).evaluate(input => {
    const style = getComputedStyle(input.nextElementSibling);
    return [input.matches(":focus-visible"), style.outlineStyle, style.outlineWidth, style.transitionDuration];
  });
  assert.deepEqual(segmentFocus, [true, "solid", "3px", "0s"]);
  await page.keyboard.press("ArrowRight");
  assert.equal(await view.getByRole("radio", { name: "List" }).isChecked(), true);
  assert.equal(await page.getByRole("region", { name: "Schematic of the Satpura Range" }).isVisible(), false);
  assert.equal(await page.locator("[data-result-row]:visible").count(), 3);
  await page.keyboard.press("ArrowLeft");

  const layerPanel = page.locator("[data-map-layers]");
  await layerPanel.locator("summary").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  const tree = layerPanel.getByRole("switch", { name: "Tree cover (ESA WorldCover 2021)" });
  assert.equal(await tree.evaluate(input => input.matches(":focus-visible")), true);
  await page.keyboard.press("Space");
  assert.equal(await tree.isChecked(), false);
  assert.equal(await page.locator(".cartography .tree-layer").isVisible(), false);
  await page.keyboard.press("Space");
  assert.equal(await tree.isChecked(), true);
  await layerPanel.locator("summary").focus();
  await page.keyboard.press("Enter");

  const time = page.getByRole("region", { name: "Schematic of the Satpura Range" })
    .getByRole("group", { name: "Time window", exact: true });
  await time.getByRole("radio", { name: "24 h" }).focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await time.getByRole("radio", { name: "7 d" }).isChecked(), true);
  const slider = page.getByRole("slider", { name: "Observation age" });
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await slider.getAttribute("aria-valuetext"), "1 h before latest observation");
  assert.equal(await page.locator("[data-result-row]").first().getAttribute("aria-pressed"), "true");
  await page.clock.install();
  const play = page.getByRole("button", { name: "Play", exact: true });
  await play.focus();
  await page.keyboard.press("Enter");
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  await pause.waitFor();
  await page.clock.runFor(750);
  assert.notEqual(await slider.inputValue(), "1");
  await page.keyboard.press("Enter");
  await play.waitFor();
  await slider.focus();
  await page.keyboard.press("End");
  assert.equal(await page.locator("[data-map-marker]:visible").count(), 0);
  await page.keyboard.press("Home");

  const sheet = page.locator("[data-sheet]");
  const handle = sheet.locator("[data-sheet-handle]");
  if (size === "phone") {
    await handle.focus();
    assert.equal(await sheet.getAttribute("data-snap"), "peek");
    await page.keyboard.press("ArrowUp");
    assert.equal(await sheet.getAttribute("data-snap"), "half");
    assert.equal(await sheet.locator("[data-sheet-body]").evaluate(node => getComputedStyle(node).transitionDuration), "0s");
    if (captures) await sheet.screenshot({ path: join(captures, `design-sheet-390-${colorScheme}.png`) });
    await page.keyboard.press("End");
    assert.equal(await sheet.getAttribute("data-snap"), "full");
    await page.keyboard.press("Escape");
    assert.equal(await sheet.getAttribute("data-snap"), "peek");
    assert.equal(await handle.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press("Space");
    assert.equal(await sheet.getAttribute("data-snap"), "half");
  } else {
    assert.equal(await handle.isVisible(), false);
  }

  const markers = page.locator("[data-map-marker] button");
  await markers.first().focus();
  assert.equal(await page.getByRole("tooltip").isVisible(), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("tooltip").count(), 0);
  await page.keyboard.press("Enter");
  const rows = page.locator("[data-result-row]");
  assert.equal(await rows.first().getAttribute("aria-pressed"), "true");
  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await markers.nth(1).getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByRole("link", { name: /NASA FIRMS · sample fp-02/ }).isVisible(), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-hotspot-target][aria-pressed="true"]').count(), 0);
  if (size === "phone") {
    // The first Escape clears the row selection. From the handle it closes the sheet.
    await handle.focus();
    await page.keyboard.press("Escape");
    assert.equal(await sheet.getAttribute("data-snap"), "peek");
  }

  const statePicker = page.getByRole("combobox", { name: "Map state to preview" });
  for (const state of ["loading", "empty", "delayed", "no-results", "error"]) {
    await statePicker.selectOption(state);
    const specimen = page.locator(`[data-map-state="${state}"]`);
    assert.equal(await specimen.isVisible(), true);
    if (captures && size === "desktop") await page.locator("[data-state-specimen]").screenshot({
      path: join(captures, `design-map-${state}-${colorScheme}.png`),
    });
  }
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.focus();
  await page.keyboard.press("Enter");
  assert.equal(await statePicker.inputValue(), "loading");
  assert.equal(await statePicker.evaluate(select => select === document.activeElement), true);
}

async function checkHeader(page, size, colorScheme) {
  const focus = page.locator(":focus");
  const menu = page.locator(".mobile-menu");
  const phone = size === "phone";
  const opener = page.getByRole("button", { name: "Search place or fire ID" });
  const theme = page.getByRole("combobox", { name: "Colour theme" });
  await page.keyboard.press("Tab");
  assert.equal(await focus.textContent(), "Skip to content");
  await page.keyboard.press("Enter");
  assert.equal(await focus.getAttribute("id"), "main");
  await page.getByRole("banner").getByRole("link", { name: "Open FIMRA home" }).focus();

  if (phone) {
    assert.equal(Math.round((await page.locator(".site-header").boundingBox()).height), 52);
    assert.equal(await page.locator(".site-search kbd").isVisible(), false);
    assert.equal(await theme.count(), 0);
    await page.keyboard.press("Tab");
    assert.equal(await opener.evaluate(control => control === document.activeElement), true);
    await page.keyboard.press("Tab");
    assert.equal(await focus.textContent(), "Menu");
    await page.keyboard.press("Enter");
    assert.equal(await menu.getAttribute("open"), "");
    await axe(page, "Open navigation menu", ".mobile-menu");
  }
  for (const label of ["Overview", "Fire Map", "Places", "Season", "Data", "Methods", "For agencies"]) {
    await page.keyboard.press("Tab");
    assert.equal((await focus.textContent()).trim(), label);
  }
  if (!phone) {
    await page.keyboard.press("Tab");
    assert.equal(await opener.evaluate(control => control === document.activeElement), true);
  }
  await page.keyboard.press("Tab");
  assert.ok(await theme.evaluate(select => select === document.activeElement));
  assert.equal(await theme.inputValue(), "system");
  const opposite = colorScheme === "light" ? "dark" : "light";
  await theme.selectOption(opposite);
  await page.waitForFunction(value => document.documentElement.dataset.theme === value, opposite);
  if (phone) {
    await page.keyboard.press("Escape");
    assert.equal(await menu.getAttribute("open"), null);
    assert.equal(await focus.textContent(), "Menu");
  }
  await page.reload();
  if (phone) await menu.locator("summary").click();
  assert.equal(await theme.inputValue(), opposite);
  await theme.selectOption("system");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), colorScheme);
  if (phone) await menu.locator("summary").click();
  else await theme.blur();
}

async function checkSearch(page) {
  const focus = page.locator(":focus");
  const opener = page.getByRole("button", { name: "Search place or fire ID" });
  const dialog = page.getByRole("dialog", { name: "Search Open FIMRA" });
  const input = dialog.getByRole("combobox", { name: "Place name or fire ID" });
  const requests = [];
  const record = request => requests.push(request.url());
  page.on("request", record);
  await opener.focus();
  await page.keyboard.press("Enter");
  assert.equal(await input.evaluate(field => field === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await focus.innerText(), "Close");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await input.evaluate(field => field === document.activeElement), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-haspopup") === "dialog");
  await page.keyboard.press("Control+k");
  await input.fill("IN-2026-CG-0418");
  await dialog.getByText("Enter the full fire ID.", { exact: true }).waitFor();
  await input.fill("not a place");
  await dialog.getByText("No places found.", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-haspopup") === "dialog");
  await page.locator("#main").focus();
  await page.keyboard.press("/");
  await input.fill("pradesh");
  await dialog.getByRole("option").first().waitFor();
  await axe(page, "search dialog", "#site-search-dialog");
  await page.keyboard.press("ArrowUp");
  assert.match(await dialog.getByRole("option", { selected: true }).innerText(), /^Uttar Pradesh/);
  await page.keyboard.press("ArrowDown");
  assert.match(await dialog.getByRole("option", { selected: true }).innerText(), /^Andhra Pradesh/);
  await input.fill("kerala");
  const match = dialog.getByRole("option", { name: "Kerala State" });
  await match.waitFor();
  await page.keyboard.press("ArrowDown");
  assert.equal(await input.getAttribute("aria-activedescendant"), await match.getAttribute("id"));
  page.off("request", record);
  assert.deepEqual(requests, [], "Search never calls a network endpoint");
  await page.keyboard.press("Enter");
  await page.waitForURL(url + "places/?state=Kerala");
  await page.getByRole("heading", { name: "Kerala", level: 1 }).waitFor();
  await page.locator("[data-place-detail]").getByText("Published place data is unavailable.", { exact: true }).waitFor();
}

async function checkReferencePages(portalUrl, pointer) {
  for (const [route, ready] of [
    ["data", "Publication rights (JSON)"],
    ["methods", "Feed source credits"],
  ]) {
    for (const [size, viewport] of Object.entries(sizes)) {
      for (const colorScheme of ["light", "dark"]) {
        const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
        const page = await context.newPage();
        const errors = [];
        const requests = [];
        const transferSizes = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("request", request => requests.push(request));
        page.on("requestfinished", request => transferSizes.push(request.sizes()));
        await page.clock.setFixedTime(new Date(pointer.generated_at));
        await load(page, portalUrl + route + "/");
        await page.getByText(ready, { exact: true }).waitFor();
        await page.waitForLoadState("networkidle");
        await checkPublicNotice(page);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${route} reflows`);
        assert.ok(!requests.some(request => request.url().endsWith("/manifest.json")), `${route} defers the full manifest`);
        const bytes = (await Promise.all(transferSizes)).reduce((sum, size) => sum + size.responseHeadersSize + size.responseBodySize, 0);
        if (size === "phone") assert.ok(bytes > 0 && bytes <= 250_000, `${route} phone with live files uses ${bytes} bytes`);
        console.log(`${route} ${viewport.width} with published files, ${colorScheme}: ${bytes} bytes`);
        await axe(page, `${route} with published files, ${colorScheme}`);
        if (referenceCaptures) await capturePage(page, `${route}-${viewport.width}-${colorScheme}.png`, referenceCaptures);

        if (route === "data") {
          const gis = page.getByRole("region", { name: "Add Fire Map data to GIS" });
          assert.equal(await gis.getByRole("link").getAttribute("href"), "https://data.fimra.cloud/published/ogc");
          const snapshot = page.getByRole("link", { name: "Last 24 hours (GeoJSON)" });
          assert.ok((await snapshot.getAttribute("href")).endsWith(pointer.points_24h));
          assert.match(await snapshot.locator("..").innerText(), /KB gzip/);
          assert.match(await page.getByRole("link", { name: "Last 7 days (FlatGeobuf)" }).locator("..").innerText(), /68 KB/);
          const downloaded = page.waitForEvent("download");
          await snapshot.press("Enter");
          assert.equal((await downloaded).suggestedFilename(), "hotspots-24h.geojson");
          assert.ok(!requests.some(request => request.method() === "HEAD" && request.url().includes(".fgb")));
          const rights = page.getByRole("table", { name: "Published source terms and credits" });
          await rights.getByText("Contains modified Copernicus Sentinel data 2025–2026.").waitFor();
          const picker = page.getByRole("button", { name: "Browse daily and monthly downloads" });
          await picker.press("Enter");
          const csv = page.getByRole("link", { name: "Hotspots (CSV)" });
          await csv.waitFor();
          assert.equal(requests.filter(request => request.url().endsWith("/downloads.json")).length, 1);
          assert.match(await csv.getAttribute("href"), /\/daily\/\d{4}-\d{2}-\d{2}\/points\.csv$/);
          await page.getByRole("combobox", { name: "Period", exact: true }).selectOption("monthly");
          assert.match(await csv.getAttribute("href"), /\/monthly\/\d{4}-\d{2}\/points\.csv$/);
          await picker.press("Enter");
          await picker.press("Enter");
          assert.equal(requests.filter(request => request.url().endsWith("/downloads.json")).length, 1);
          assert.ok(!requests.some(request => request.url().endsWith("/manifest.json")), "The picker uses the download inventory");
          await page.getByRole("combobox", { name: "Area", exact: true }).selectOption("999");
          await page.getByRole("combobox", { name: "District", exact: true }).selectOption("9999");
          const district = page.getByRole("link", { name: "Demo District summary (JSON)" });
          assert.match(await district.getAttribute("href"), /\/areas\/district\/9999\/summary\.json$/);
          await page.getByRole("link", { name: /Demo District .* season \(JSON\)/ }).waitFor();
          await axe(page, "Archive and district picker");
        } else {
          await page.getByText(fixtureRecurrenceLabel, { exact: true }).waitFor();
          assert.equal(await page.locator("[data-stage] time:visible").count(), 5);
          assert.equal(await page.locator("[data-stage=publish] time").getAttribute("datetime"), pointer.generated_at);
          assert.equal(await page.locator("[data-stage=enrichment] time").getAttribute("datetime"), pointer.map_as_of);
          const firms = page.locator("[data-timing-source=firms]");
          await firms.getByText("Current", { exact: true }).waitFor();
          await firms.getByText("1 min ago", { exact: true }).waitFor();
          await firms.getByText("1 h 2 min ago", { exact: true }).waitFor();
          await page.locator("[data-timing-source=lsasaf]").getByText("Not enabled", { exact: true }).waitFor();
          assert.equal(await page.locator("[data-footprint=viirs]").getAttribute("width"), "9.75");
          assert.equal(await page.locator("[data-footprint=modis]").getAttribute("width"), "26");
          for (const fallback of await page.locator("details.chart-table").all()) {
            await fallback.locator("summary").press("Enter");
            assert.ok(await fallback.getByRole("table").isVisible());
          }
          await axe(page, "Feed and footprint tables");
        }
        assert.deepEqual(errors, []);
        await context.close();
      }
    }
  }
}

async function checkPortal({ url: portalUrl, dataUrl }) {
  const paths = {
    home: "", places: "places/", state: "places/demo-state-999/",
    district: "places/demo-state-999/demo-district-9999/", season: "season/",
  };
  const pointer = await fetch(dataUrl + "latest.json").then(response => response.json());
  await checkReferencePages(portalUrl, pointer);
  const points = await fetch(dataUrl + pointer.points_24h).then(response => response.json());
  const expected = {
    home: "Most activity, last 7 days", places: "Tree-cover hotspot counts by place",
    state: "Leading districts", district: "Days with detections", season: "Season coverage",
  };
  for (const [name, path] of Object.entries(paths)) {
    for (const viewport of Object.values(sizes)) for (const colorScheme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date(pointer.generated_at));
      const requests = [];
      const errors = [];
      page.on("requestfinished", request => requests.push(request));
      page.on("pageerror", error => errors.push(error.message));
      await load(page, portalUrl + path);
      await page.getByText(expected[name], { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      await checkPublicNotice(page);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} reflows`);
      const bytes = (await Promise.all(requests.map(request => request.sizes()))).reduce((sum, size) => sum + size.responseHeadersSize + size.responseBodySize, 0);
      if (viewport.width === 390) assert.ok(bytes > 0 && bytes <= 250_000, `${name} phone uses ${bytes} bytes`);
      console.log(`${name} ${viewport.width} with published areas, ${colorScheme}: ${bytes} bytes`);
      await axe(page, `${name} ${viewport.width} with published areas, ${colorScheme}`);
      if (captures) await capturePage(page, `published-${name}-${viewport.width}-${colorScheme}.png`);
      if (["home", "state", "district"].includes(name)) {
        const tiers = await page.locator("[data-tracked-list] .status-pill").evaluateAll(pills => pills.map(pill => pill.dataset.tone));
        assert.ok(tiers.length > 0 && tiers.every(tone => tone === "neutral"), `${name} uses neutral fire tiers`);
      }
      if (["state", "district", "season"].includes(name)) {
        const recurrence = page.getByRole("region", { name: "Repeat detections" });
        await recurrence.getByText(fixtureRecurrenceLabel, { exact: true }).waitFor();
        await recurrence.getByText("View data table").press("Enter");
        await recurrence.getByRole("table", { name: "VIIRS satellites by calendar year" })
          .getByText("NOAA-20, NOAA-21", { exact: true }).first().waitFor();
        await axe(page, `${name} recurrence with coverage open, ${colorScheme}`);
        await recurrence.getByText("View data table").press("Enter");
      }
      const fallbacks = page.locator("details.chart-table");
      for (const fallback of await fallbacks.all()) {
        await fallback.locator("summary").press("Enter");
        assert.ok(await fallback.getByRole("table").isVisible());
        await fallback.locator("summary").press("Enter");
      }
      if (name === "home") {
        assert.ok(await page.locator("[data-overview-symbols] circle").count());
        assert.equal(await page.locator(".kpi-number").first().textContent(), points.features.length.toLocaleString("en-IN"));
        assert.equal(await page.locator(".kpi-number").nth(1).textContent(), "300");
        assert.equal(await page.locator("canvas").count(), 0);
        assert.equal(await page.getByRole("link", { name: "Open Fire Map", exact: true }).getAttribute("href"), "/map/");
        assert.ok(await page.evaluate(() => !performance.getEntriesByType("resource").some(entry => /maplibre|cartography/.test(entry.name))));
        const fire = page.getByRole("link", { name: /Fire in Demo District district/ });
        assert.equal(await fire.getAttribute("href"), "/fires/?id=" + dossierIds.large);
        assert.equal(await page.getByRole("link", { name: "Demo State", exact: true }).getAttribute("href"), "/places/demo-state-999/");
        assert.equal(await page.locator("[data-source-freshness] [data-feed-state=current]").count(), 2);
        await page.getByText("Latest observation", { exact: false }).first().waitFor();
      }
      if (name === "places") {
        const directory = page.getByRole("table", { name: "Tree-cover hotspot counts by place" });
        await page.getByRole("button", { name: "Last 7 days", exact: true }).press("Enter");
        assert.equal(await page.locator("[aria-sort]").getAttribute("aria-sort"), "ascending");
        assert.match(await directory.locator("tbody tr").first().innerText(), /India/);
        await directory.getByRole("row", { name: /^Quiet and Still Territory/ }).waitFor();
        await page.getByRole("switch", { name: "Only places with activity" }).press("Space");
        assert.equal(await directory.locator("tbody tr").count(), 2);
        await page.getByRole("searchbox", { name: "Find a state or district" }).fill("Second");
        const result = directory.getByRole("row", { name: /^Second District/ });
        await result.waitFor();
        await axe(page, `district search results, ${viewport.width}, ${colorScheme}`);
        const cell = result.getByRole("cell", { name: "219", exact: true });
        await cell.scrollIntoViewIfNeeded();
        const count = await cell.boundingBox();
        assert.ok(count);
        await page.mouse.click(count.x + count.width / 2, count.y + count.height / 2);
        await page.waitForURL(portalUrl + "places/demo-state-999/second-district-10000/", { waitUntil: "commit" });
      }
      if (name === "state" || name === "district") {
        const placeName = name === "state" ? "Demo State" : "Demo District";
        const mapLink = page.getByRole("link", { name: `View ${placeName} on Fire Map` });
        await mapLink.waitFor();
        if (name === "state") {
          assert.equal(await mapLink.getAttribute("href"), "/map/?window=7d#bbox=76,21,79,24");
        } else {
          await page.waitForFunction(() => document.querySelector("[data-place-map]").href.includes("view="));
          const destination = new URL(await mapLink.getAttribute("href"), portalUrl);
          assert.equal(destination.hash, "#place=9999");
          const [lon, lat, zoom] = destination.searchParams.get("view").split(",").map(Number);
          assert.ok(lon > 75 && lon < 80 && lat > 20 && lat < 25 && zoom >= 5);
        }
        const download = await page.getByRole("link", { name: `Download ${name} data` }).getAttribute("href");
        assert.equal((await page.request.get(download)).ok(), true);
        assert.equal(await page.getByRole("link", { name: /Fire in Demo District district/ }).getAttribute("href"),
          "/fires/?id=" + dossierIds.large);
      }
      if (name === "state") {
        assert.equal(await page.getByRole("link", { name: "All districts" }).getAttribute("href"), "/places/?districts=demo-state-999");
        assert.equal(await page.getByRole("link", { name: "Demo District", exact: true }).getAttribute("href"),
          "/places/demo-state-999/demo-district-9999/");
      }
      if (name === "district") {
        await page.getByText(/median 12.5 MW/).waitFor();
        assert.equal(await page.locator(".calendar-day[data-gap]").count(), 1);
        assert.equal(await page.locator(".calendar-day[data-partial]").count(), 1);
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Demo State" }).waitFor();
      }
      if (name === "season") {
        await page.getByText("Archive began during the season", { exact: false }).waitFor();
        await page.getByText("March–April", { exact: true }).waitFor();
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  }

  const earlyContext = await browser.newContext({ viewport: sizes.phone });
  const early = await earlyContext.newPage();
  try {
    await early.route("**/seasons/2025/summary.json", async route => {
      const response = await route.fetch();
      const season = await response.json();
      season.coverage.complete_days_end_exclusive = "2025-12-06";
      await route.fulfill({ response, json: season });
    });
    await load(early, portalUrl + paths.district);
    await early.getByRole("heading", { name: "Early season compared" }).waitFor();
    await early.locator("[data-curve-plot] rect").first().waitFor({ state: "attached" });
    await axe(early, "early-season comparison");
    await load(early, portalUrl + "places/quiet-territory-98/");
    await early.getByText("No recent tracked fires in the published listing for this state this season.").waitFor();
  } finally {
    await earlyContext.close();
  }

  const search = await browser.newPage({ viewport: sizes.phone });
  await search.route("**/places/paths.json", route => route.fulfill({ json: [] }));
  await load(search, portalUrl);
  await search.getByRole("button", { name: "Search place or fire ID" }).click();
  const input = search.getByRole("combobox", { name: "Place name or fire ID" });
  await input.fill("9999");
  const result = search.getByRole("option", { name: /^Demo District/ });
  await result.waitFor();
  assert.match(await result.innerText(), /Demo State · LGD 9999/);
  await input.press("ArrowDown");
  await input.press("Enter");
  await search.waitForURL(portalUrl + "places/?place=demo-state-999%2Fdemo-district-9999");
  await search.getByRole("heading", { name: "Demo District", level: 1 }).waitFor();
  // GitHub Pages serves the site's 404 document on missing paths.
  await search.route(portalUrl + "places/demo-state-999/demo-district-9999/", async route => {
    const fallback = await search.request.get(portalUrl + "404.html");
    await route.fulfill({ response: fallback, status: 404 });
  });
  await search.goto(portalUrl + "places/demo-state-999/demo-district-9999/", { waitUntil: "commit" });
  await search.waitForURL(portalUrl + "places/?place=demo-state-999%2Fdemo-district-9999");
  await search.getByRole("heading", { name: "Demo District", level: 1 }).waitFor();
  await search.getByRole("button", { name: "Search place or fire ID" }).click();
  await search.route("**/events/latest.json", async route => {
    await search.getByText("Searching…", { exact: true }).waitFor();
    await route.continue();
  }, { times: 1 });
  await input.fill(dossierIds.large.toLowerCase());
  await search.getByRole("option", { name: new RegExp(dossierIds.large) }).waitFor();
  await input.press("ArrowDown");
  await input.press("Enter");
  await search.waitForURL(portalUrl + "fires/?id=" + dossierIds.large);
  await search.close();
  console.log("Published routes, deep-link fallback, search shards, sorting and chart tables passed");
}

async function capturePage(page, filename, directory = captures) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].filter(image => image.getClientRects().length).map(async image => {
      image.loading = "eager";
      await image.decode();
    }));
    window.scrollTo(0, 0);
  });
  await page.screenshot({ path: join(directory, filename), fullPage: true, scale: "css" });
}

async function checkLinks() {
  const page = await browser.newPage();
  const documents = new Map();
  const links = [];
  for (const path of Object.values(routes)) {
    await load(page, url + path);
    const { ids, hrefs } = await page.evaluate(() => ({
      ids: [...document.querySelectorAll("[id]")].map(node => node.id),
      hrefs: [...document.querySelectorAll("a[href]")].map(node => node.href),
    }));
    assert.equal(new Set(ids).size, ids.length, `Duplicate HTML IDs on ${url + path}`);
    documents.set(url + path, new Set(ids));
    links.push(...hrefs.map(href => ({ href, from: url + path })));
  }
  const checkedFiles = new Set();
  for (const { href, from } of links) {
    const target = new URL(href);
    if (target.origin !== new URL(url).origin) continue;
    const hash = decodeURIComponent(target.hash.slice(1));
    target.hash = "";
    assert.ok(target.href.startsWith(url), `${from} links outside the base path: ${href}`);
    if (documents.has(target.href)) {
      if (hash) assert.ok(documents.get(target.href).has(hash), `${from} links to a missing anchor: ${href}`);
    } else if (!checkedFiles.has(target.href)) {
      const response = await page.request.get(target.href);
      assert.equal(response.status(), 200, `${from} links to a missing file: ${href}`);
      checkedFiles.add(target.href);
    }
  }
  for (const anchor of legacyAnchors) assert.ok(documents.get(url).has(anchor), `Missing home anchor #${anchor}`);
  const software = await page.request.get(url + "licenses/third-party.txt");
  const licences = await software.text();
  for (const name of ["d3-dsv", "flatgeobuf", "h3-js", "maplibre-gl", "pmtiles", "satellite.js", "three"]) {
    assert.ok(licences.includes(`\n${name}@`), `Missing licence for ${name}`);
  }
  assert.match(licences, /Apache License/);
  assert.match(licences, /Protomaps LLC/);
  for (const name of ["season", "live"]) {
    const response = await page.request.get(url + `data/${name}-map.svg`);
    assert.equal(response.status(), 200);
    assert.ok(await page.evaluate(svg => {
      const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
      return doc.documentElement.localName === "svg" && !doc.querySelector("parsererror");
    }, await response.text()), `${name} map has valid SVG markup`);
  }
  await page.close();
  console.log(`Local links, base path and legacy anchors passed at ${new URL(url).pathname}`);
}

try {
  await checkLinks();
  for (const [route, path] of Object.entries(routes)) {
    for (const [size, viewport] of Object.entries(sizes)) {
      for (const colorScheme of ["light", "dark"]) {
        const context = await browser.newContext({
          viewport, colorScheme, deviceScaleFactor: size === "phone" ? 2 : 1,
          reducedMotion: "reduce",
        });
        const page = await context.newPage();
        const issues = collectProblems(page);
        const label = `${route} ${viewport.width} ${colorScheme}`;
        await load(page, url + path);
        await page.waitForLoadState("networkidle");
        await checkPublicNotice(page);
        const initial = await transfers(page);
        if (size === "phone") assert.ok(initial <= 250_000, `${label} uses ${initial} bytes`);
        assert.deepEqual(await sceneTransfers(page), [], `${label} defers Three.js and live textures`);
        if (route === "methods") {
          assert.ok(await page.evaluate(() => performance.getEntriesByType("resource")
            .every(entry => !/\/(pass-scan|terrain-[23])-/.test(entry.name))), `${label} defers unselected still frames`);
        }
        console.log(`${label}: ${initial} bytes first view`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${label} reflows`);
        if (size === "phone") {
          assert.ok(await page.locator("th, td").evaluateAll(cells => cells.every(cell =>
            getComputedStyle(cell).overflowWrap === "normal")), `${label} keeps words intact in tables`);
        }
        await axe(page, label);
        if (route === "missing") {
          assert.equal(await page.locator(".site-header [aria-current]").count(), 0);
          assert.ok(await page.getByRole("link", { name: "Browse places" }).isVisible());
        }
        await checkHeader(page, size, colorScheme);
        if (captures) await capturePage(page, `${route}-${viewport.width}-${colorScheme}.png`);
        if (route === "home" && size === "phone") await checkSearch(page);
        if (route === "design") await checkDesign(page, size, colorScheme);
        if (route === "map") {
          assert.ok(await page.getByText("The live map runs on the Fire Map host.").isVisible());
          assert.equal(await page.locator("canvas").count(), 0);
        }
        assert.deepEqual(issues, [], label);
        await context.close();
      }
    }
  }

  await checkSatellitePlayback();
  await checkPagesNotice(browser);
  await checkFireMap({ browser, axe, sizes: { ...sizes, laptop: { width: 1280, height: 720 } }, checkPortal, checkDossier });

  const tour = await browser.newPage({ viewport: sizes.phone, reducedMotion: "reduce" });
  const issues = collectProblems(tour);
  await load(tour, url + routes.agency);
  const tabs = tour.getByRole("tablist", { name: "Agency product tour" });
  const clips = ["Control room", "Field app", "Dashboard and exports"];
  await tabs.getByRole("tab", { name: clips[0] }).focus();
  for (const title of clips) {
    const tab = tabs.getByRole("tab", { name: title });
    assert.equal(await tab.getAttribute("aria-selected"), "true");
    const panel = tour.getByRole("tabpanel", { name: title });
    const clip = panel.getByRole("button", { name: `Play clip (${title.toLowerCase()})` });
    await clip.press("Enter");
    await panel.getByRole("button", { name: `Pause clip (${title.toLowerCase()})` }).press("Enter");
    assert.equal(await panel.locator("video").evaluate(element => element.paused), true);
    await tab.press("ArrowRight");
  }
  assert.deepEqual(issues, []);
  await tour.close();

  const zoom = await browser.newPage({ viewport: { width: 320, height: 700 }, reducedMotion: "reduce" });
  for (const path of Object.values(routes)) {
    await load(zoom, url + path);
    await zoom.addStyleTag({ content: "html { font-size: 200% !important; }" });
    const width = await zoom.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 320, `${path || "home"} reflows to ${width}px`);
  }
  await zoom.close();

  const staticPage = await browser.newPage({ javaScriptEnabled: false, viewport: sizes.phone });
  await load(staticPage);
  await staticPage.locator(".mobile-menu summary").press("Enter");
  await staticPage.locator(".mobile-menu").getByRole("link", { name: "Methods" }).press("Enter");
  assert.equal(staticPage.url(), url + routes.methods);
  await staticPage.locator("#pass > summary").press("Enter");
  const stillPass = staticPage.locator("[data-satellite-pass]");
  assert.equal(await stillPass.getByRole("button", { name: "Play pass" }).count(), 0);
  assert.ok(await stillPass.locator("[data-pass-poster] img").isVisible());
  await stillPass.locator("summary").click();
  assert.equal(await stillPass.locator("[data-tab-panel]:visible img").count(), 3);
  assert.deepEqual(await sceneTransfers(staticPage), []);
  assert.equal(await staticPage.getByRole("combobox", { name: "Colour theme" }).count(), 0);
  await staticPage.close();

  const noGl = await browser.newPage({ viewport: sizes.desktop });
  await noGl.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type.startsWith("webgl") ? null : getContext.call(this, type, ...args);
    };
  });
  await load(noGl, url + routes.methods);
  await noGl.locator("#pass > summary").press("Enter");
  const pass = noGl.locator("[data-satellite-pass]");
  await pass.getByRole("button", { name: "Play pass" }).press("Enter");
  await pass.getByText("The 3D pass is unavailable.", { exact: false }).waitFor();
  assert.equal(await pass.locator("canvas").count(), 0);
  assert.ok(await pass.getByRole("tablist", { name: "Satellite pass steps" }).isVisible());
  await noGl.close();
  console.log("Keyboard, 320px reflow with 200% text, reduced motion, no-JS and WebGL fallback checks passed");
} finally {
  await browser.close();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
