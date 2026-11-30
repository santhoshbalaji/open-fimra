import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import { serveDist } from "./serve-dist.mjs";

const { server, url } = await serveDist({ base: process.env.SITE_BASE ?? "/open-fimra/" });
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const captures = process.env.SITE_CAPTURES;
const illustrationCaptures = process.env.SITE_ILLUSTRATION_CAPTURES;
const chapters = ["opening", "scale", "space", "live", "journey", "fire-sources", "roles", "handoffs",
  "product", "deploy", "open-source", "involved", "footer"];
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
if (captures) await mkdir(captures, { recursive: true });
if (illustrationCaptures) await mkdir(illustrationCaptures, { recursive: true });

async function axe(page, label, scope) {
  const audit = new AxeBuilder({ page });
  if (scope) audit.include(scope);
  const { violations } = await audit.analyze();
  assert.deepEqual(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(n => n.target) })), [], label);
  console.log(`${label}: zero axe violations`);
}

async function load(page, destination = url) {
  const response = await page.goto(destination);
  assert.equal(response?.status(), 200);
  await page.evaluate(() => document.fonts.ready);
}

async function selectMarch(page) {
  // The stage is lazy-loaded when it intersects the viewport. Visiting the
  // chapter heading alone can leave the stage and its hidden controls below it.
  await page.locator("#scale .map-stage").scrollIntoViewIfNeeded();
  const picker = page.getByRole("combobox", { name: "Detection month" });
  await picker.waitFor();
  await picker.scrollIntoViewIfNeeded();
  await picker.selectOption("4");
  // These nodes can be outside the rendered part of a content-visibility chapter.
  assert.equal(await page.locator("#map-period").textContent(), "March 2026");
  assert.equal(await page.locator("#month-count").textContent(), "71,296 detections");
}

async function transfers(page) {
  return page.evaluate(() => {
    const resources = [
      ...performance.getEntriesByType("navigation"),
      ...performance.getEntriesByType("resource"),
    ];
    return resources.filter(entry => !/\.(webm|mp4)$/.test(entry.name))
      .reduce((sum, entry) => sum + entry.transferSize, 0);
  });
}

function collectProblems(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  page.on("request", request => {
    if (!request.url().startsWith(url) && !request.url().startsWith("blob:")) errors.push(request.url());
  });
  return errors;
}

const sceneRequest = /\/satellite-scene[.\-].*\.js$|\/illustration\/earth-.*\.webp$/;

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
  const theme = page.getByRole("combobox", { name: "Colour theme" });
  const opposite = colorScheme === "light" ? "dark" : "light";
  await theme.selectOption(opposite);
  await page.waitForFunction(expected => document.querySelector('[data-capture="hero"] img').currentSrc.includes(expected),
    `hero-${opposite}-`);
  await theme.selectOption("system");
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
    const errors = collectProblems(page);
    await load(page, url + "methods/");
    await page.waitForLoadState("networkidle");
    const initial = await transfers(page);
    assert.ok(initial <= 250_000, `methods phone 2x ${colorScheme} uses ${initial} bytes`);
    console.log(`methods phone 2x ${colorScheme}: ${initial} bytes first view`);
    const pass = page.locator("[data-satellite-pass]");
    const play = pass.getByRole("button", { name: "Play pass", exact: true });
    const canvas = pass.locator("canvas");
    await play.focus();
    await play.scrollIntoViewIfNeeded();
    await page.waitForLoadState("networkidle");
    assert.deepEqual(await sceneTransfers(page), []);
    if (illustrationCaptures) await captureIllustration(pass, `pass-before-play-${colorScheme}.png`);
    await page.keyboard.press("Enter");
    await canvas.waitFor();
    const requested = await sceneTransfers(page);
    assert.ok(requested.some(pathname => pathname.includes("satellite-scene")));
    assert.ok(requested.some(pathname => pathname.endsWith(`earth-${colorScheme}.webp`)));
    assert.equal(await pass.getByRole("button", { name: "Pause pass" }).count(), 1);
    if (illustrationCaptures) {
      // A frame midway through playback shows the scan lines and the newly visible hotspots.
      await page.waitForTimeout(5100);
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
  const label = `design ${size} ${colorScheme}`;
  await load(page, url + "design/");
  await page.waitForLoadState("networkidle");
  const initial = await transfers(page);
  const budget = size === "phone" ? 250_000 : 300_000;
  assert.ok(initial <= budget, `${label} uses ${initial} bytes (budget ${budget})`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${label} reflows`);
  assert.equal(await page.getByRole("link", { name: "Design system" }).getAttribute("href"), new URL("design/", url).pathname);
  assert.ok(!await page.evaluate(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("maplibre"))));
  const theme = page.getByRole("combobox", { name: "Colour theme" });
  const opposite = colorScheme === "light" ? "dark" : "light";
  assert.equal(await theme.inputValue(), "system");
  await theme.selectOption(opposite);
  await page.waitForFunction(value => document.documentElement.dataset.theme === value, opposite);
  await page.reload();
  assert.equal(await theme.inputValue(), opposite);
  await theme.selectOption("system");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), colorScheme);
  await axe(page, label);
  await checkIllustrations(page, size, colorScheme);
  if (captures) {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].filter(image => image.getClientRects().length).map(async image => {
        image.loading = "eager";
        await image.decode();
      }));
    });
    await page.screenshot({
      path: join(captures, `design-${size}-${colorScheme}.png`),
      fullPage: size === "desktop",
    });
  }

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

  const time = page.getByRole("group", { name: "Time window" });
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
  console.log(`${label}: ${initial} bytes first view`);
}

try {
  for (const [size, viewport] of Object.entries(sizes)) {
    for (const colorScheme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
      const page = await context.newPage();
      const issues = collectProblems(page);
      await load(page);
      await page.waitForLoadState("networkidle");
      const initial = await transfers(page);
      const budget = size === "phone" ? 250_000 : 300_000;
      assert.ok(initial <= budget, `${size} ${colorScheme} first view uses ${initial} bytes (budget ${budget})`);

      await page.keyboard.press("Tab");
      assert.equal(await page.locator(":focus").innerText(), "Skip to content");
      await page.keyboard.press("Enter");
      assert.equal(await page.locator(":focus").getAttribute("id"), "main");
      await page.locator(".upcoming summary").focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      assert.equal(await page.locator(":focus").innerText(), "Live this week");
      await page.keyboard.press("Enter");
      assert.equal(new URL(page.url()).hash, "#live");
      assert.equal(await page.locator(":focus").getAttribute("id"), "live");
      await page.locator(".upcoming summary").focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      assert.equal(await page.locator(":focus").innerText(), "Fire data sources");
      await page.keyboard.press("Enter");
      assert.equal(new URL(page.url()).hash, "#fire-sources");
      assert.equal(await page.locator(":focus").getAttribute("id"), "fire-sources");
      await page.waitForFunction(() => document.querySelector('.chapter-nav a[href="#fire-sources"]')
        .getAttribute("aria-current") === "location");
      await axe(page, `fire sources ${size} ${colorScheme}`, "#fire-sources");
      for (const chapter of chapters) {
        const target = page.locator(chapter === "footer" ? "footer" : `#${chapter}`);
        if (!await target.count()) continue;
        if (chapter === "opening") await page.evaluate(() => window.scrollTo(0, 0));
        else await target.evaluate(element => element.scrollIntoView({ block: "start" }));
        await page.waitForLoadState("networkidle");
        if (captures) {
          if (chapter === "scale") {
            await page.waitForFunction(() => document.querySelector("#hex-map polygon") ||
              document.querySelector("#scale .hex-poster").naturalWidth > 0);
          }
          await page.screenshot({ path: join(captures, `${size}-${colorScheme}-${chapter}.png`) });
        }
      }
      await selectMarch(page);
      assert.equal(await page.locator(".globe-toggle").isVisible(), false);
      assert.equal(await page.locator(".static-frame:visible").count(), 4);
      await axe(page, `${size} ${colorScheme}`);
      const complete = await transfers(page);
      assert.ok(complete <= 2_000_000, `Scroll uses ${complete} bytes`);
      assert.deepEqual(issues, []);
      console.log(`${size} ${colorScheme}: ${initial} bytes first view, ${complete} bytes after scrolling`);
      if (captures) {
        for (const [name, selector] of [
          ["season-map", ".scale .season-map"], ["weekly-map", ".live-map"],
          ["journey-dispatch", ".timing-note"], ["tour-phone", ".tour-phone .device-mat"],
          ["tour-dashboard", ".tour:last-child .device-mat"],
        ]) {
          await page.locator(selector).evaluate(element => element.scrollIntoView({ block: "center" }));
          await page.waitForLoadState("networkidle");
          await page.screenshot({ path: join(captures, `${size}-${colorScheme}-${name}.png`) });
        }
      }
      await page.locator("#hex-map").focus();
      await page.keyboard.press("ArrowRight");
      assert.match(await page.locator("#cell-status").textContent(), /cell centre/);
      await load(page, url + "methods/");
      await page.waitForLoadState("networkidle");
      const methodsInitial = await transfers(page);
      assert.ok(methodsInitial <= budget, `methods ${size} ${colorScheme} first view uses ${methodsInitial} bytes`);
      console.log(`methods ${size} ${colorScheme}: ${methodsInitial} bytes first view`);
      await axe(page, `methods ${size} ${colorScheme}`);
      assert.deepEqual(issues, []);
      if (captures) await page.screenshot({ path: join(captures, `${size}-${colorScheme}-methods.png`) });
      await checkDesign(page, size, colorScheme);
      assert.deepEqual(issues, []);
      await context.close();
    }
  }

  await checkSatellitePlayback();

  const playback = await browser.newPage({ viewport: sizes.phone });
  await load(playback);
  await playback.getByRole("button", { name: "Play orbit" }).click();
  await playback.locator(".hero-visual[data-live]").waitFor();
  await playback.getByRole("button", { name: "Pause orbit" }).click();
  await playback.locator("#product").scrollIntoViewIfNeeded();
  for (const title of ["monitor and route", "acknowledge in the field", "analyse and export"]) {
    const clip = playback.getByRole("button", { name: `Play clip (${title})` });
    await clip.click();
    await playback.getByRole("button", { name: `Pause clip (${title})` }).click();
    const video = playback.locator(".tour-figure").filter({ has: clip }).locator("video");
    assert.equal(await video.evaluate(element => element.paused), true);
  }
  await playback.close();

  const zoom = await browser.newPage({ viewport: { width: 320, height: 700 }, reducedMotion: "reduce" });
  for (const path of ["", "methods/", "design/"]) {
    await load(zoom, url + path);
    await zoom.addStyleTag({ content: "html { font-size: 200% !important; }" });
    const width = await zoom.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 320, `${path || "landing"} reflows to ${width}px`);
    if (!path) {
      const chapter = zoom.locator("#fire-sources");
      await chapter.evaluate(element => element.scrollIntoView({ block: "start" }));
      assert.ok(await chapter.evaluate(element => element.scrollWidth <= element.clientWidth),
        "Fire sources chapter reflows at 320px with 200% text");
    }
  }
  await zoom.close();

  const staticPage = await browser.newPage({ javaScriptEnabled: false, viewport: sizes.phone });
  await load(staticPage);
  for (const name of ["season", "live"]) {
    const response = await staticPage.request.get(url + `data/${name}-map.svg`);
    assert.equal(response.status(), 200);
    assert.ok(await staticPage.evaluate(svg => {
      const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
      return doc.documentElement.localName === "svg" && !doc.querySelector("parsererror");
    }, await response.text()), `${name} map has valid SVG markup`);
  }
  assert.equal(await staticPage.locator(".hex-poster").isVisible(), true);
  assert.equal(await staticPage.locator("#month").isVisible(), false);
  assert.equal(await staticPage.locator(".static-frame:visible").count(), 4);
  assert.equal(await staticPage.locator(".journey-list li:visible").count(), 7);
  assert.equal(await staticPage.locator("#journey + #fire-sources .feed-list li:visible").count(), 6);
  assert.equal(await staticPage.locator("#fire-sources .fire-timeline li:visible").count(), 3);
  assert.equal(await staticPage.locator(".globe-toggle").isVisible(), false);
  await load(staticPage, url + "design/");
  const controlSpecimen = staticPage.getByRole("region", { name: "Controls and motion" });
  assert.equal(await controlSpecimen.locator("[data-tab-panel]:visible").count(), 2);
  const stillPass = staticPage.locator("[data-satellite-pass]");
  assert.equal(await stillPass.getByRole("button", { name: "Play pass" }).count(), 0);
  assert.ok(await stillPass.locator("[data-pass-poster] img").isVisible());
  await stillPass.locator("summary").click();
  assert.equal(await stillPass.locator("[data-tab-panel]:visible img").count(), 3);
  assert.deepEqual(await sceneTransfers(staticPage), []);
  assert.equal(await staticPage.locator("[data-result-row]:visible").count(), 3);
  assert.equal(await staticPage.locator("[data-map-state]:visible").count(), 5);
  assert.equal(await staticPage.getByRole("combobox", { name: "Colour theme" }).count(), 0);
  await staticPage.close();

  const tablet = await browser.newPage({ viewport: { width: 768, height: 1024 }, colorScheme: "dark" });
  await load(tablet, url + "design/");
  assert.equal(await tablet.locator(".column-sample > div:visible").count(), 8);
  const primary = tablet.getByRole("button", { name: "Apply filters" });
  const controlStyle = () => primary.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.backgroundColor, style.transitionDuration];
  });
  const [background, duration] = await controlStyle();
  assert.equal(duration, "0.12s");
  await primary.hover();
  await tablet.waitForFunction(original => getComputedStyle(document.querySelector(".button-samples .primary")).backgroundColor !== original, background);
  assert.equal(await tablet.locator("[data-sheet-handle]").isVisible(), false);
  assert.ok(await tablet.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  await tablet.close();

  const missingArchive = await browser.newPage({ viewport: sizes.phone });
  await missingArchive.route("**/data/hexagons.json", route => route.abort());
  await load(missingArchive, url + "#scale");
  await missingArchive.locator("#scale .season-map").scrollIntoViewIfNeeded();
  await missingArchive.getByText("Interactive map unavailable. The full season is shown.").waitFor();
  await missingArchive.locator(".hex-poster").waitFor();
  assert.equal(await missingArchive.locator("#month").isVisible(), false);
  await missingArchive.close();

  const noGl = await browser.newPage({ viewport: sizes.desktop });
  await noGl.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type.startsWith("webgl") ? null : getContext.call(this, type, ...args);
    };
  });
  await load(noGl);
  await noGl.getByRole("button", { name: "Play orbit" }).click();
  await noGl.waitForFunction(() => document.getElementById("globe-status").textContent.includes("unavailable"));
  assert.equal(await noGl.locator(".hero-visual[data-live]").count(), 0);
  await selectMarch(noGl);
  await load(noGl, url + "design/");
  const pass = noGl.locator("[data-satellite-pass]");
  await pass.getByRole("button", { name: "Play pass" }).press("Enter");
  await pass.getByText("The 3D pass is unavailable.", { exact: false }).waitFor();
  assert.equal(await pass.locator("canvas").count(), 0);
  assert.ok(await pass.getByRole("tablist", { name: "Satellite pass steps" }).isVisible());
  await noGl.close();
  console.log("Keyboard, 320px at 200% text, reduced motion, no-JS and WebGL fallback checks passed");
} finally {
  await browser.close();
  server.close();
}
