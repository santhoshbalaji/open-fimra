import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { cellToLatLng, latLngToCell } from "h3-js";
import { join } from "node:path";
import { buildDossiers, dossierIds } from "./dossier-fixture.mjs";
import { checkDelivery } from "./check-delivery.mjs";
import { buildPublication, fixtureRecurrenceLabel, fixtureTime } from "./fire-map-fixture.mjs";
import { addressPublication } from "./object-fixture.mjs";
import { serveDist } from "./serve-dist.mjs";

export async function checkPublicNotice(page) {
  const notice = page.locator("[data-public-notice]");
  assert.ok(await notice.isVisible());
  assert.match(await page.locator("body").innerText(), /Not an official government service\./);
  assert.equal(await notice.getByRole("link", { name: "112", exact: true }).getAttribute("href"), "tel:112");
  assert.doesNotMatch(await page.locator("body").innerText(), /\balert\b/i);
}

async function buildRootSite(dist, dataUrl, hostUrl = "", dossier = "0", recurrence = "", optical = "0", outlook = "0", groundReports = "0", satellite = "0") {
  const build = spawn(process.execPath, ["node_modules/astro/astro.js", "build", "--outDir", dist], {
    env: { ...process.env, SITE_BASE: "/", PUBLIC_FIRE_MAP_DATA_URL: dataUrl, PUBLIC_FIRE_MAP_HOST_URL: hostUrl,
      PUBLIC_FIRE_DOSSIER: dossier, PUBLIC_RECURRENCE: recurrence, PUBLIC_FIRE_IMAGERY_CROPS: optical,
      PUBLIC_FIRE_WEATHER_OUTLOOK: outlook, PUBLIC_FIRE_GROUND_REPORTS: groundReports,
      PUBLIC_SATELLITE_PICTURES: satellite },
    stdio: "inherit",
  });
  const [code] = await once(build, "close");
  assert.equal(code, 0, "Root site build");
}

async function countHotspotPixels(canvas) {
  const image = (await canvas.screenshot()).toString("base64");
  return canvas.page().evaluate(async image => {
    const png = await fetch(`data:image/png;base64,${image}`).then(res => res.blob()).then(createImageBitmap);
    const sample = new OffscreenCanvas(png.width, png.height).getContext("2d");
    sample.drawImage(png, 0, 0);
    const { data } = sample.getImageData(0, 0, png.width, png.height);
    let pixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > data[i + 1] + 28 && data[i] > data[i + 2] + 20) pixels++;
    }
    return pixels;
  }, image);
}

async function checkSatellite(page, mapUrl, ready, capture, size) {
  const colours = { "2026-06-20": "rgb(240 240 240)", "2026-06-18": "rgb(70 100 60)", "2026-06-15": null, "2026-06-10": "rgb(110 90 60)" };
  await page.goto("about:blank");
  const tiles = Object.fromEntries(await page.evaluate(colours => Object.entries(colours).map(([date, colour]) => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 256, height: 256 });
    const context = canvas.getContext("2d");
    if (colour) {
      context.fillStyle = colour;
      context.fillRect(0, 0, 256, 256);
    }
    return [date, canvas.toDataURL().split(",")[1]];
  }), colours));
  const requests = [];
  let available = true;
  const headers = { "access-control-allow-origin": "*" };
  await page.route("https://cmr.earthdata.nasa.gov/**", route => {
    requests.push(route.request().url());
    return available ? route.fulfill({ headers, json: { feed: { entry: Object.keys(tiles).map(date =>
      ({ title: "HLS.S30.T44QQK.demo.v2.0", time_start: `${date}T05:12:11.000Z` })) } } }) : route.fulfill({ status: 503, headers });
  });
  await page.route("https://gibs.earthdata.nasa.gov/**", route => {
    requests.push(route.request().url());
    const date = /\/(\d{4}-\d{2}-\d{2})\//.exec(route.request().url())[1];
    return route.fulfill({ headers, contentType: "image/png", body: Buffer.from(tiles[date], "base64") });
  });
  const control = page.locator("[data-satellite]");
  await page.goto(mapUrl);
  await ready(page);
  assert.ok(!await control.isVisible(), "Satellite waits for a close view");
  await page.goto(mapUrl + "?view=78.38,22.46,11");
  await ready(page);
  await control.waitFor();
  assert.deepEqual(requests, [], "NASA is not contacted before Satellite is chosen");
  await control.getByText("Satellite", { exact: true }).click();
  const date = control.locator("time");
  await date.filter({ hasText: "18 Jun 2026" }).waitFor();
  assert.match(page.url(), /background=satellite/);
  assert.ok(await control.getByText(/Not live\. This picture cannot prove what burned\./).isVisible());
  await page.waitForLoadState("networkidle");
  await capture(page, `satellite-${size}`);
  const newer = control.getByRole("button", { name: "Newer picture" });
  await control.getByRole("button", { name: "Older picture" }).click();
  await date.filter({ hasText: "10 Jun 2026" }).waitFor();
  assert.equal(await control.getByRole("button", { name: "Older picture" }).getAttribute("aria-disabled"), "true");
  await newer.click();
  await date.filter({ hasText: "18 Jun 2026" }).waitFor();
  await newer.click();
  await control.getByText("No newer clear picture found.").waitFor();
  await control.getByText("Map", { exact: true }).click();
  assert.ok(!await date.isVisible());
  assert.doesNotMatch(page.url(), /background=/);
  await page.goBack();
  await date.filter({ hasText: "18 Jun 2026" }).waitFor();
  available = false;
  await page.goto(mapUrl + "?view=78.38,22.46,11&background=satellite");
  await control.getByText("Satellite picture not available now.").waitFor();
  assert.ok(await page.locator("[data-map-results] li").count(), "Hotspots remain when NASA is unavailable");
}

export async function checkPagesNotice(browser) {
  const root = await mkdtemp(join(tmpdir(), "fire-map-pages-"));
  const dist = join(root, "dist");
  const published = join(root, "published");
  const host = "https://maps.example.invalid/map/";
  let site;
  let page;
  try {
    await buildRootSite(dist, "", host, "");
    await buildPublication(published, "live");
    site = await serveDist({ base: "/", directory: dist, published: () => published });
    page = await browser.newPage();
    const requests = [];
    page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/published/")) requests.push(request.url()); });
    await page.goto(site.url + "map/");
    await checkPublicNotice(page);
    assert.ok(await page.getByText("The live map runs on the Fire Map host.").isVisible());
    assert.equal(await page.getByRole("link", { name: "Open the live Fire Map" }).getAttribute("href"), host);
    assert.equal(await page.locator("canvas").count(), 0);
    assert.deepEqual(requests, []);
    assert.equal((await page.request.get(site.url + "fires/")).status(), 404, "Dossier defaults off");
    for (const path of ["map/", "methods/", "data/", "places/", "season/"]) {
      const response = await page.request.get(site.url + path);
      assert.doesNotMatch(await response.text(), /data-recurrence-toggle|id="detection-recurrence"|data-outlook-toggle|id="fire-weather-outlook"|data-satellite-details|Global Imagery Browse Services/);
    }
    console.log("Pages root build with an empty data URL keeps the Fire Map host notice");

    await buildRootSite(dist, site.url + "published/");
    const liveMarkup = await readFile(join(dist, "map", "index.html"), "utf8");
    assert.ok(/data-fire-map/.test(liveMarkup), "The rebuilt page includes the live map");
    assert.ok(!/<input[^>]+data-outlook-toggle/.test(liveMarkup), "The live map defaults the outlook off");
  } finally {
    await page?.close();
    if (site) await new Promise(resolve => site.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

export async function checkFireMap({ browser, axe, sizes, checkPortal, checkDossier, checkMap }) {
  const root = await mkdtemp(join(tmpdir(), "fire-map-browser-"));
  const captures = process.env.SITE_FIRE_MAP_CAPTURES;
  const dist = join(root, "dist");
  let mode = "live";
  let site;
  let data;
  try {
    if (captures) await mkdir(captures, { recursive: true });
    for (const variant of ["live", "empty", "stale", "missing", "oversize"]) {
      await buildPublication(join(root, variant), variant);
    }
    await buildDossiers(join(root, "live"));
    const addressed = join(root, "objects");
    await buildPublication(addressed, "live");
    await addressPublication(addressed);
    await buildDossiers(addressed, true);
    site = await serveDist({ base: "/", directory: dist });
    const { url } = site;
    data = await serveDist({ base: "/", published: () => join(root, mode), origin: new URL(url).origin });
    const dataUrl = data.url + "published/";
    await buildRootSite(dist, dataUrl, "", "1", "1", "1", "1", "1", "1");
    if (checkDossier) await checkDossier({ browser, axe, sizes, url, checkPublicNotice });
    if (checkPortal) await checkPortal({ url, dataUrl });
    if (!checkMap) return;
    await checkDelivery(browser, url, dataUrl);
    const mapUrl = url + "map/";
    const staticMap = await browser.newPage({ javaScriptEnabled: false });
    try {
      const requests = [];
      staticMap.on("request", request => requests.push(request.url()));
      await staticMap.goto(mapUrl);
      const notice = staticMap.locator("noscript .map-noscript");
      await notice.waitFor();
      assert.match(await notice.innerText(), /The live map and list need JavaScript\./);
      assert.ok(!requests.some(href => href.startsWith(dataUrl) || /\/maplibre-gl\.[^/]+\.js$/.test(href)));
    } finally {
      await staticMap.close();
    }
    async function newPage(viewport = sizes.desktop, colorScheme = "light") {
      const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
      const page = await context.newPage();
      await page.clock.setFixedTime(fixtureTime);
      return { context, page };
    }
    async function capture(page, name) {
      if (captures) await page.screenshot({ path: join(captures, `map-${name}.png`), scale: "css" });
    }
    async function ready(page) {
      await page.locator("[data-map-tools]").first().waitFor();
      await page.locator("[data-map-state=loading]").waitFor({ state: "hidden" });
      await page.waitForLoadState("networkidle");
    }

    mode = "objects";
    const objectPage = await newPage();
    try {
      const paths = [];
      objectPage.page.on("request", request => {
        if (request.url().startsWith(dataUrl)) paths.push(request.url().slice(dataUrl.length));
      });
      const page = objectPage.page;
      await page.goto(mapUrl);
      await ready(page);
      assert.ok(paths.some(path => /^o\/.*-hotspots-24h\.geojson$/.test(path)));
      await page.goto(mapUrl + "?view=78.38,22.46,12&hotspot=2");
      await ready(page);
      await page.locator("[data-map-detail]").getByText("18.6 MW", { exact: true }).waitFor();
      assert.ok(paths.some(path => /^o\/.*-points\.csv$/.test(path)));
      await page.goto(url + "data/");
      await page.getByRole("button", { name: "Browse daily and monthly downloads" }).click();
      const csv = page.getByRole("link", { name: "Hotspots (CSV)" });
      await csv.waitFor();
      assert.match(await csv.getAttribute("href"), /\/o\/.*-points\.csv$/);
      await page.getByRole("link", { name: "India summary (JSON)" }).waitFor();
      await page.goto(url + "fires/?id=" + dossierIds.alias);
      await page.getByText("The record you requested was merged into this one.").waitFor();
      await page.getByText("3.2–7.4 m/s", { exact: true }).waitFor();
      assert.ok(paths.some(path => /^o\/.*-id-index\.json$/.test(path)));
      assert.ok(paths.some(path => /^o\/.*-id\.json$/.test(path)));
      assert.ok(paths.every(path => !path.includes("/events/id/") && !path.endsWith("/manifest.json")));
      assert.ok(!paths.some(path => /-fwi-.*\.pmtiles$/.test(path)), "The outlook waits for the toggle");
      await page.goto(mapUrl + "?outlook=1&view=78.38,22.46,8");
      await ready(page);
      const outlook = page.locator("[data-outlook-panel]");
      await outlook.getByText(/Model run .* IST · 0.5° model grid/).waitFor();
      const valid = outlook.getByRole("combobox", { name: "Valid date (IST)" });
      assert.equal(await valid.locator("option").count(), 3);
      assert.equal(await outlook.getByRole("link", { name: "FSI Van Agni" }).getAttribute("href"),
        "https://vanagniportal.fsiforestfire.gov.in/");
      const nextDay = new Date(+fixtureTime + 86_400_000).toISOString().slice(0, 10);
      const nextTile = page.waitForResponse(response => response.url().endsWith(`-fwi-${nextDay}.pmtiles`) && response.status() === 206);
      await valid.selectOption({ index: 1 });
      await nextTile;
      await page.getByRole("switch", { name: "Fire weather outlook" }).press("Space");
      assert.ok(!await outlook.isVisible());
      for (const place of ["demo-state-999", "demo-state-999/demo-district-9999"]) {
        await page.goto(url + "places/?place=" + place);
        const region = page.locator("[data-regional-outlook]");
        await region.getByText("Model-based regional summary").waitFor();
        await region.getByRole("cell", { name: "19.4", exact: true }).first().waitFor();
        assert.equal(await region.getByRole("link", { name: "Synthetic forecast credit" }).count(), 1);
      }
      await page.clock.setFixedTime(new Date(+fixtureTime + 2 * 86_400_000));
      await page.goto(mapUrl + "?outlook=1");
      await outlook.getByText("Outlook unavailable", { exact: true }).waitFor();

    } finally {
      await objectPage.context.close();
      mode = "live";
    }

    for (const viewport of [sizes.desktop, sizes.phone]) {
      const { page, context } = await newPage(viewport);
      try {
        await checkSatellite(page, mapUrl, ready, capture, viewport === sizes.phone ? "phone" : "desktop");
      } finally {
        await context.close();
      }
    }

    for (const color of ["light", "dark"]) {
      const { page, context } = await newPage(sizes.phone, color);
      try {
        const fetched = [];
        page.on("response", response => {
          if (response.url().includes("/areas/recurrence/")) fetched.push(response);
        });
        await page.goto(mapUrl + "?view=78.38,22.46,9&layers=");
        await ready(page);
        assert.equal(fetched.length, 0, "The optional archive waits for the toggle");
        const menu = page.getByRole("button", { name: "Layers", exact: true });
        await menu.press("Enter");
        const layer = page.getByRole("switch", { name: "Detection recurrence" });
        await layer.press("Space");
        const coverage = page.getByText(fixtureRecurrenceLabel, { exact: true });
        await coverage.waitFor();
        const key = page.getByRole("list", { name: "Periods per 5 km cell" });
        assert.deepEqual((await key.locator("li:visible").allTextContents()).map(label => label.trim()), ["0", "1", "2–3", "4"]);
        assert.deepEqual(await key.locator(".swatch").first().evaluate(node => [node.offsetWidth, node.offsetHeight]), [20, 12]);
        await page.waitForLoadState("networkidle");
        assert.ok(fetched.some(response => response.url().endsWith("/grid.pmtiles") && response.status() === 206));
        await page.getByText("Map centre · 2 fire seasons · 4 calendar years", { exact: true }).waitFor();
        const metric = page.getByRole("combobox", { name: "Periods with detections" });
        await metric.selectOption("years");
        assert.ok(await key.getByText("7+", { exact: true }).isVisible());
        assert.equal(new URL(page.url()).searchParams.get("recurrence"), "1");
        await axe(page, `Detection recurrence layer, ${color}`);
        await capture(page, `recurrence-${color}`);
        await layer.press("Space");
        assert.ok(!await coverage.isVisible());
      } finally {
        await context.close();
      }
    }

    const summary = await newPage(sizes.phone);
    try {
      const { page } = summary;
      const pointer = await (await page.request.get(dataUrl + "latest.json")).json();
      const day = await (await page.request.get(dataUrl + pointer.points_24h)).json();
      const freshness = await (await page.request.get(dataUrl + pointer.freshness)).json();
      const svg = await page.request.get(url + "data/live-map.svg");
      assert.equal(svg.status(), 200);
      const poster = await svg.text();
      assert.ok(poster.includes(new Date(pointer.map_as_of).toISOString()));
      assert.match(poster, /<path /, "The seven-day SVG contains published points");

      // Sentinel-3 also reports in this fixture. The map test below still checks an enabled feed with no report.
      freshness.feeds.push({ ...freshness.feeds[0], source: "cdse" });
      await page.route("**/freshness.json", route => route.fulfill({
        json: freshness, headers: { "Access-Control-Allow-Origin": new URL(url).origin },
      }));
      for (const path of ["data/", "methods/"]) {
        await page.goto(url + path);
        await checkPublicNotice(page);
        const counts = page.locator("[data-snapshot-counts]");
        await counts.scrollIntoViewIfNeeded();
        await counts.locator("dl").waitFor();
        assert.equal(await counts.locator("[data-count-day]").textContent(), day.features.length.toLocaleString("en-IN"));
        if (await counts.getAttribute("data-count-masked") === null) {
          // The checked-in FlatGeobuf fixture contains 300 sampled points.
          assert.equal(await counts.locator("[data-count-week]").textContent(), "300");
        } else {
          // Methods shows how many 24-hour tree-cover hotspots the fixed-heat mask removed.
          assert.match(await counts.locator("[data-count-week]").textContent(), /^\d[\d,]*$/);
        }
        assert.equal(await counts.locator("time").getAttribute("datetime"), pointer.map_as_of);
        assert.match(await counts.locator("time").textContent(), /IST · .*UTC/);
        await page.waitForLoadState("networkidle");
        if (path !== "data/") continue;
        const panel = page.locator("[data-source-freshness]");
        for (const [source, enabled] of Object.entries(freshness.enabled_sources)) {
          const row = panel.locator(`[data-live-source="${source}"]`);
          await row.getByText(enabled ? "Current" : "Not enabled", { exact: true }).waitFor();
          if (enabled) assert.doesNotMatch(await row.textContent(), /planned/i);
        }
        await panel.getByText("Suomi NPP", { exact: true }).waitFor();
        await panel.getByText("Terra", { exact: true }).waitFor();
        assert.equal(await panel.getByText("Retired", { exact: true }).count(), 2);
      }
      await page.route("**/freshness.json", route => route.fulfill({
        status: 503, headers: { "Access-Control-Allow-Origin": new URL(url).origin },
      }));
      // The pages ask a few more times before they say so.
      await page.goto(url + "data/");
      const unknown = page.locator("[data-source-freshness]").getByText("Status unavailable", { exact: true });
      await unknown.first().waitFor({ state: "attached" });
      assert.equal(await unknown.count(), 4);
      await page.goto(mapUrl);
      await ready(page);
      await page.locator("[data-map-feed-details] summary").click();
      const unknownFeeds = page.getByRole("list", { name: "Source freshness" }).getByText("Status unavailable", { exact: true });
      await unknownFeeds.first().waitFor({ state: "attached" });
      assert.equal(await unknownFeeds.count(), 4);
      assert.ok(await page.locator("[data-map-results] button").count(), "Map points still load without feed status");
    } finally {
      await summary.context.close();
    }
    console.log("Shared snapshot counts, live source status, outage fallback and seven-day SVG passed");

    for (const viewport of Object.values(sizes)) {
      for (const color of ["light", "dark"]) {
        const { page, context } = await newPage(viewport, color);
        const errors = [];
        page.on("pageerror", e => errors.push(e.message));
        page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
        const requests = [];
        const terrainRanges = [];
        const finished = [];
        page.on("request", request => requests.push(request.url()));
        page.on("response", response => {
          if (response.url().endsWith(".pmtiles") && response.status() === 206) {
            terrainRanges.push([response.url(), response.headers()["content-range"]]);
          }
        });
        page.on("requestfinished", request => finished.push(request.sizes()));
        await page.goto(mapUrl);
        await ready(page);
        await checkPublicNotice(page);
        if (viewport.width === 390) assert.equal((await page.locator(".site-header").boundingBox()).height, 52);
        assert.match(await page.locator("[data-map-notice]").textContent(),
          /^In an emergency in India, call 112\. To report a fire, contact the local forest department\./);
        const safety = page.locator("[data-map-rights] summary");
        if (viewport.width === 390) {
          assert.ok((await page.locator(".map-notices").boundingBox()).height <= 48);
          assert.ok(await page.getByText("Possible fires, not confirmed. A blank area does not mean no fire.", { exact: true }).isVisible());
          const toolbar = await page.locator(".map-timebar").evaluate(node =>
            [...node.querySelectorAll(":scope > :is(fieldset, button)")].map(control => control.getBoundingClientRect().toJSON()));
          assert.ok(toolbar.slice(1).every((box, i) => box.y > toolbar[i].y || box.x - toolbar[i].right >= 7.9),
            "Phone toolbar controls have token-sized gaps");
          await page.waitForFunction(() => {
            const stage = document.querySelector(".map-stage").getBoundingClientRect();
            const sheet = document.querySelector("[data-results-sheet]").getBoundingClientRect();
            const camera = document.querySelector("[data-map-view]").textContent.match(/([\d.]+)° N.* · z([\d.]+)/);
            if (!camera) return false;
            const [, lat, zoom] = camera.map(Number);
            const mercator = value => -Math.asinh(Math.tan(value * Math.PI / 180)) / (2 * Math.PI);
            const tip = stage.height / 2 + (mercator(8) - mercator(lat)) * 512 * 2 ** zoom;
            return tip < sheet.top - stage.top;
          });
          await safety.getByText("Safety and credits").click();
          assert.ok(await page.locator(".map-safety-text").isVisible());
          await safety.getByText("Safety and credits").click();
        } else {
          assert.ok(await page.locator("[data-map-notice]").isVisible());
        }
        if (captures && (viewport.width === 390 || viewport.width === 1440)) {
          await page.screenshot({ path: join(captures, `map-${viewport.width}-${color}.png`), scale: "css" });
        }
        assert.ok(!requests.some(url => url.endsWith("h3-r3.json")), "The default map derives hexagons from the tree-cover list");
        assert.ok(requests.some(url => url.endsWith("hotspots-24h.geojson")), "Default window reads points");
        assert.ok(requests.some(url => url.endsWith("physical.json")), "Physical basemap requested");
        assert.ok(!requests.some(url => /fgb|\/daily\/|\/basemap\/|\.pmtiles|hotspot-events/.test(url)), "First load defers week, details and terrain");
        assert.ok(requests.every(href => href.startsWith(url) || href.startsWith(dataUrl) || href.startsWith("blob:")),
          "Map requests stay on the site and configured data host");
        const bytes = (await Promise.all(finished)).reduce((sum, size) =>
          sum + size.responseHeadersSize + size.responseBodySize, 0);
        assert.ok(bytes > 0 && bytes <= 650_000, `Fire Map first load was ${bytes} bytes`);
        console.log(`Fire Map ${viewport.width}px ${color} cold load: ${bytes} bytes`);
        const canvas = page.locator(".maplibregl-canvas");
        const feedDetails = page.locator("[data-map-feed-details] summary");
        await feedDetails.click();
        const feeds = page.getByRole("list", { name: "Source freshness" });
        const quiet = feeds.getByRole("listitem").filter({ hasText: "Sentinel-3" });
        const disabled = feeds.getByRole("listitem").filter({ hasText: "EUMETSAT" });
        await quiet.getByText("No report", { exact: true }).waitFor();
        await disabled.getByText("Not enabled", { exact: true }).waitFor();
        assert.doesNotMatch(await feeds.textContent(), /planned/i);
        assert.notEqual(await quiet.locator("svg path").getAttribute("d"),
          await disabled.locator("svg path").getAttribute("d"), "The freshness icons are distinct");
        await feedDetails.click();
        assert.equal(await page.locator("[data-map-mode]").textContent(), "Tree-cover hotspots grouped in hexagons");
        await axe(page, `live Fire Map ${viewport.width}px ${color}`);
        if (viewport.width >= 768) {
          const legend = page.locator("[data-desktop-legend]");
          await legend.getByText("Legend", { exact: true }).click();
          assert.ok(await legend.locator("dl").evaluate(list => list.scrollHeight <= list.clientHeight + 1));
          await capture(page, `legend-${viewport.width}-${color}`);
          await legend.getByText("Legend", { exact: true }).click();
        }
        await capture(page, `national-${viewport.width}-${color}`);
        const bottom = await page.locator(".map-notices").boundingBox();
        assert.ok(bottom.y + bottom.height <= viewport.height + 1, "The map notice fits in the initial viewport");
        const layerMenu = page.locator("#fire-map-layers");
        const count = await page.locator("[data-list-count]").textContent();
        await page.getByRole("button", { name: "Layers", exact: true }).click();
        const mode = page.getByRole("group", { name: "Hexagons count" });
        assert.equal(await mode.getByRole("radio", { name: "Tree cover only" }).isChecked(), true);
        await mode.getByText("All land", { exact: true }).click();
        await page.waitForFunction(() => document.querySelector("[data-map-mode]").textContent === "All-land observations grouped in hexagons");
        assert.equal(await page.locator("[data-list-count]").textContent(), count);
        if (viewport.width === 390) {
          const panel = await layerMenu.boundingBox();
          assert.ok(panel.y + panel.height <= bottom.y + 1, "Layers ends above the safety notice");
          assert.ok(await page.locator("[data-sheet-handle]").isHidden(), "Layers replaces the list sheet");
          await layerMenu.getByText("Legend", { exact: true }).waitFor();
        }
        await axe(page, `Layers ${viewport.width}px ${color}`);
        await capture(page, `layers-${viewport.width}-${color}`);
        await page.getByRole("button", { name: "Close layers", exact: true }).click();

        // Centre the canvas on inland terrain beyond the old 39° N crop.
        await page.goto(mapUrl + "?view=90,42,5&layers=");
        await ready(page);
        const image = (await canvas.screenshot()).toString("base64");
        const land = await page.evaluate(async image => {
          const png = await fetch(`data:image/png;base64,${image}`).then(res => res.blob()).then(createImageBitmap);
          const sample = new OffscreenCanvas(1, 1).getContext("2d");
          return [[0.67, 0.08], [0.5, 0.5]].map(([x, y]) => {
            sample.drawImage(png, Math.floor(png.width * x), Math.floor(png.height * y), 1, 1, 0, 0, 1, 1);
            const rgb = sample.getImageData(0, 0, 1, 1).data.slice(0, 3);
            return "#" + Array.from(rgb, channel => channel.toString(16).padStart(2, "0")).join("");
          });
        }, image);
        const landColor = color === "light" ? "#efece3" : "#18252c";
        // Allow small rasterisation differences between GPUs; ocean or a blank frame differs by far more.
        const near = (a, b) => [1, 3, 5].every(i => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)) <= 4);
        assert.ok(land.every(sample => near(sample, landColor)), `Land fills the view beyond the national relief frame: ${land.join(", ")}`);

        await Promise.all([
          ...["terrain", "tree"].map(layer => page.waitForResponse(response =>
            response.url().endsWith(`synthetic-${layer}.pmtiles`) && response.status() === 206 &&
            /^bytes [1-9]/.test(response.headers()["content-range"] ?? ""))),
          page.goto(mapUrl + "?view=74.8,15.65,9&layers=hillshade,tree"),
        ]);
        await ready(page);
        for (const layer of ["terrain", "tree"]) {
          const ranges = terrainRanges.filter(([url]) => url.endsWith(`synthetic-${layer}.pmtiles`)).map(([, range]) => range);
          assert.ok(ranges.some(range => /^bytes 0-/.test(range)), `${layer} reads the header by range`);
          assert.ok(ranges.some(range => /^bytes [1-9]/.test(range)), `${layer} reads the visible WebP tile by range`);
        }
        await capture(page, `terrain-${viewport.width}-${color}`);
        if (viewport === sizes.desktop) {
          const menu = page.getByRole("button", { name: "Layers", exact: true });
          const both = await canvas.screenshot();
          await menu.click();
          await page.getByText("About the basemap", { exact: true }).click();
          assert.ok(await page.getByText(/observations near borders and coasts may be missing/).isVisible());
          await page.getByRole("switch", { name: /Tree cover/ }).press("Space");
          await page.getByRole("button", { name: "Close layers" }).click();
          const reliefOnly = await canvas.screenshot();
          assert.notDeepEqual(both, reliefOnly, "The tree toggle removes the rendered tree tiles");
          await menu.click();
          await page.getByRole("switch", { name: "Hillshade" }).press("Space");
          await page.getByRole("button", { name: "Close layers" }).click();
          assert.notDeepEqual(reliefOnly, await canvas.screenshot(), "The hillshade toggle removes relief");

          // Keep density off to isolate the hotspot colours from the hexagons.
          for (const zoom of [7, 9]) {
            await page.goto(mapUrl + `?view=74.8,15.65,${zoom}&layers=hotspots,hillshade,tree`);
            await ready(page);
            const count = page.locator("[data-list-count]");
            const listed = await count.textContent();
            assert.match(listed, /^[1-9][\d,]*$/);
            const hotspotPixels = await countHotspotPixels(canvas);
            await menu.click();
            await page.getByRole("switch", { name: "Tree-cover hotspots", exact: true }).press("Space");
            await page.getByRole("button", { name: "Close layers" }).click();
            await page.waitForURL(url => url.searchParams.get("layers") === "hillshade,tree");
            assert.equal(await count.textContent(), listed);
            assert.ok(hotspotPixels > await countHotspotPixels(canvas) + 80,
              `Hotspot symbols draw over the basemap at z${zoom} in ${color} theme (${listed})`);
          }
        }
        await page.goto(mapUrl + "?view=78.38,22.46,13");
        await ready(page);
        await capture(page, `detail-${viewport.width}-${color}`);
        const center = await canvas.evaluate(node => ({ x: node.clientWidth / 2, y: node.clientHeight / 2 }));
        if (viewport.width === 390) {
          await page.locator("button[data-hotspot='1']").click();
        } else {
          await canvas.hover({ position: center });
          await page.locator(".fire-tooltip-content, .fire-tooltip .maplibregl-popup-content").waitFor();
          await canvas.click({ position: center });
        }
        await page.locator("[data-map-detail]").getByText("18.6 MW", { exact: true }).waitFor();
        assert.match(page.url(), /hotspot=1/);
        assert.equal(await page.locator("button[data-hotspot='1']").getAttribute("aria-pressed"), "true");
        const inspector = page.locator("[data-map-detail]");
        await inspector.getByText("Nominal (55 of 100)", { exact: true }).waitFor();
        await inspector.getByText("22.4600° N, 78.3800° E", { exact: true }).waitFor();
        assert.ok(await inspector.getByText(/measured in megawatts/).isVisible());
        if (viewport.width === 390) {
          await page.waitForFunction(() => {
            const camera = new URLSearchParams(location.search).get("view")?.split(",").map(Number);
            if (!camera) return false;
            const stage = document.querySelector(".map-stage").getBoundingClientRect();
            const detail = document.querySelector("[data-map-detail]").getBoundingClientRect();
            const mercator = value => -Math.asinh(Math.tan(value * Math.PI / 180)) / (2 * Math.PI);
            const y = stage.height / 2 + (mercator(22.46) - mercator(camera[1])) * 512 * 2 ** camera[2];
            return Math.abs(y - (detail.top - stage.top) / 2) < 20;
          });
        }
        await inspector.getByText("Satellite detection · not confirmed", { exact: true }).waitFor();
        assert.match(await inspector.getByRole("link", { name: "Demo District, Demo State" }).getAttribute("href"), /\/places\/(?:\?place=)?demo-state-999/);
        assert.equal(await inspector.getByRole("link", { name: "Fire page" }).getAttribute("href"), "/fires/?id=" + dossierIds.tracked);
        await capture(page, `selected-${viewport.width}-${color}`);
        await inspector.getByText("Source records and measurements", { exact: true }).click();
        await page.getByText(/375 × 390 m/, { exact: false }).waitFor();
        assert.equal(await inspector.getByText("18.6 MW", { exact: true }).textContent(),
          await page.locator("button[data-hotspot='1'] .map-heat").textContent());
        await page.getByRole("link", { name: "Download the daily records (CSV)" }).waitFor();
        const panel = await inspector.boundingBox();
        assert.ok(panel.y + panel.height <= bottom.y + 1, "The inspector fits above the safety notice");
        await axe(page, `selected Fire Map ${viewport.width}px ${color}`);
        if (viewport.width === 390) {
          assert.ok(await page.locator("[data-sheet-handle]").isHidden(), "The inspector replaces the list on a phone");
          await inspector.getByRole("button", { name: "Clear selected hotspot" }).click();
          const handle = page.locator("[data-sheet-handle]");
          assert.equal(await page.locator("[data-sheet]").getAttribute("data-snap"), "half");
          await capture(page, `sheet-half-390-${color}`);
          await handle.press("End");
          assert.equal(await page.locator("[data-sheet]").getAttribute("data-snap"), "full");
          await capture(page, `sheet-full-390-${color}`);
          await handle.press("Escape");
          assert.equal(await page.locator("[data-sheet]").getAttribute("data-snap"), "peek");
          assert.equal(await handle.getAttribute("aria-expanded"), "false");
          assert.ok(await page.getByRole("button", { name: /tree-cover hotspots? in view Show list/ }).isVisible());
        }
        assert.deepEqual(errors, [], `Rendering errors at ${viewport.width} ${color}`);
        await context.close();
      }
    }
    {
      const { page, context } = await newPage();
      await page.route("**/*.pmtiles", route => route.fulfill({ status: 404 }));
      const overview = page.waitForResponse(response => response.url().endsWith("etopo-light.webp") && response.ok());
      await page.goto(mapUrl + "?view=74.8,15.65,9");
      await overview;
      await ready(page);
      assert.ok(await page.locator(".maplibregl-canvas").isVisible());
      assert.ok(await page.locator("[data-map-render-status]").isHidden());
      assert.ok(await page.locator("[data-map-state=error]").isHidden());
      await context.close();
    }

    const { page, context } = await newPage();
    await page.goto(mapUrl + "#bbox=78.30,22.36,78.51,22.54");
    await ready(page);
    assert.match(await page.locator("[data-map-view]").textContent(), /^22\.[34]\d° N, 78\.4\d° E · z1[01]/);
    await page.getByRole("button", { name: "Hottest", exact: true }).click();
    assert.equal(await page.locator("[data-map-results] button").first().getAttribute("data-hotspot"), "3");
    await page.getByRole("button", { name: "By district", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "By district", exact: true }).getAttribute("aria-pressed"), "true");
    for (const [code, longitude] of [["999", 77.5], ["9999", 78.41]]) {
      await page.goto(mapUrl + "#place=" + code);
      await page.waitForFunction(expected => {
        const lng = document.querySelector("[data-map-view]").textContent.match(/, (\d+\.\d+)° E/)?.[1];
        return Math.abs(Number(lng) - expected) < .2;
      }, longitude);
    }
    await page.goto(mapUrl + "?window=7d&age=72&source=firms&confidence=nominal&layers=density,hotspots,tree&hotspot=4&view=78.40,22.42,12");
    await ready(page);
    assert.ok(await page.getByRole("radio", { name: "7 days" }).isChecked());
    assert.equal(await page.getByRole("slider", { name: "Showing hotspots from the last" }).getAttribute("aria-valuetext"), "72 hours");
    assert.equal(await page.getByLabel("Source", { exact: true }).inputValue(), "firms");
    assert.equal(await page.getByLabel("Hotspot confidence").inputValue(), "nominal");
    assert.deepEqual(await page.locator("[name=layer]:checked").evaluateAll(inputs => inputs.map(input => input.value)),
      ["tree", "density", "hotspots"]);
    assert.equal(await page.locator("[data-map-view]").textContent(), "22.42° N, 78.40° E · z12.0");
    assert.equal(await page.locator("button[data-hotspot='4']").getAttribute("aria-pressed"), "true");
    await page.locator("[data-map-detail]").getByText("18.6 MW", { exact: true }).waitFor();
    await page.goto(mapUrl + "?window=168");
    await ready(page);
    assert.ok(await page.getByRole("radio", { name: "7 days" }).isChecked(), "Previously shared links restore the weekly window");
    await page.getByText(/Zoom in to list individual hotspots in this time window\. The map shows counts\./).waitFor();
    await page.getByRole("button", { name: "Load 7 days of tree-cover hotspots in view" }).waitFor();
    const age = page.getByRole("slider", { name: "Showing hotspots from the last" });
    await age.press("Home");
    await age.press("ArrowRight");
    await page.getByText(/Last 24 hours · all sources\. Zoom in to list individual hotspots in this time window/).waitFor();

    const [cellLat, cellLng] = cellToLatLng(latLngToCell(22.46, 78.38, 3));
    await page.goto(mapUrl + `?view=${cellLng},${cellLat},5.5`);
    await ready(page);
    const canvas = page.locator(".maplibregl-canvas");
    const center = await canvas.evaluate(node => ({ x: node.clientWidth / 2, y: node.clientHeight / 2 }));
    await canvas.hover({ position: center });
    await page.getByText(/observations in this cell/).waitFor();
    await canvas.click({ position: center });
    await page.waitForURL(url => Number(url.searchParams.get("view")?.split(",")[2]) >= 7.8);
    assert.ok(!/hotspot=/.test(page.url()), "Aggregate click changes zoom without selecting a point");
    await page.goto(mapUrl + "?view=78.38,22.46,9");
    await ready(page);
    const first = page.locator("button[data-hotspot='1']");
    await first.focus();
    await first.press("ArrowDown");
    const second = page.locator("button[data-hotspot='2']");
    assert.equal(await second.evaluate(node => node === document.activeElement), true);
    await second.press("Enter");
    await page.locator("[data-map-detail]").getByText(/^NOAA VIIRS direct · VIIRS$/).waitFor();
    await page.reload();
    await ready(page);
    assert.match(page.url(), /hotspot=2/);
    assert.equal(await second.getAttribute("aria-pressed"), "true");
    await page.getByText("State and district counts in view", { exact: true }).click();
    await page.getByRole("link", { name: /^Demo State ·/ }).waitFor();
    await page.getByRole("link", { name: /^Demo District ·/ }).waitFor();
    assert.deepEqual(await first.locator("strong, time, small").allTextContents(), [
      "Demo District, Demo State · 2 hotspots", "14:30 IST · NASA FIRMS · Nominal", "14:30 IST",
    ]);

    await page.getByRole("button", { name: /^Filters/ }).click();
    await page.getByLabel("Source", { exact: true }).selectOption("lsasaf");
    await page.locator("[data-map-state=no-results]").waitFor();
    assert.equal(await page.locator("button[data-hotspot]").count(), 0);
    await page.getByLabel("Source", { exact: true }).selectOption("firms");
    await first.waitFor();
    await page.getByLabel("Hotspot confidence").selectOption("high");
    await first.waitFor({ state: "hidden" });
    await page.getByLabel("Hotspot confidence").selectOption("");
    await page.getByRole("button", { name: "Close filters" }).click();
    await page.getByRole("slider", { name: "Showing hotspots from the last" }).press("Home");
    assert.equal(await page.locator("[data-map-age]").textContent(), "6 hours");
    assert.equal(await page.getByRole("slider", { name: "Showing hotspots from the last" }).getAttribute("aria-valuetext"), "6 hours");
    await page.getByRole("button", { name: "Layers", exact: true }).click();
    await page.getByRole("switch", { name: "Hillshade" }).press("Space");
    const range = page.waitForResponse(response => response.url().startsWith(dataUrl) &&
      response.url().endsWith(".fgb") && response.status() === 206);
    await page.getByRole("radio", { name: "7 days" }).press("Space");
    assert.match((await range).request().headers().range, /^bytes=\d+-\d*$/);
    await page.locator("button[data-hotspot='4']").waitFor();
    await page.reload();
    await ready(page);
    assert.ok(await page.getByRole("radio", { name: "7 days" }).isChecked());
    assert.equal(await page.getByLabel("Source", { exact: true }).inputValue(), "firms");
    assert.ok(!await page.getByLabel("Hillshade", { exact: true }).isChecked());
    assert.match(page.url(), /view=78\.4800/);
    await context.close();
    console.log("Fire Map aggregate and point selection, filters, range reads and URL state passed");

    const states = await newPage();
    const pageStates = states.page;
    await pageStates.route("**/published/latest.json", route => route.fulfill({ status: 503 }));
    await pageStates.goto(mapUrl, { waitUntil: "commit" });
    await pageStates.locator("[data-map-state=error]").waitFor();
    await pageStates.unroute("**/published/latest.json");
    mode = "missing";
    await pageStates.getByRole("button", { name: "Retry", exact: true }).click();
    await pageStates.getByText("The published observation files are missing or could not be reached.").waitFor();
    mode = "empty";
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await pageStates.route("**/published/latest.json", async route => {
      await hold;
      await route.continue();
    });
    await pageStates.getByRole("button", { name: "Retry", exact: true }).click();
    await pageStates.locator("[data-map-state=loading]").waitFor();
    assert.ok(await pageStates.locator("[data-map-shimmer]").isVisible());
    release();
    await pageStates.locator("[data-map-state=empty]").waitFor();
    await pageStates.getByText("Observation rights", { exact: true }).click();
    await pageStates.getByText("No Copernicus Sentinel-3 observations in this snapshot.", { exact: true }).waitFor();
    await pageStates.unroute("**/published/latest.json");
    mode = "stale";
    await pageStates.goto(mapUrl);
    await pageStates.locator("[data-map-state=delayed]").getByText(/1 d 7 h ago/).waitFor();
    assert.equal(await pageStates.locator(".map-title .status-pill").getAttribute("data-tone"), "warn");
    await pageStates.locator("[data-map-feed-details] summary").click();
    await pageStates.getByRole("list", { name: "Source freshness" }).getByText("Delayed", { exact: true }).first().waitFor();
    mode = "oversize";
    let dayRequests = 0;
    pageStates.on("request", request => { if (request.url().endsWith("hotspots-24h.geojson")) dayRequests++; });
    await pageStates.goto(mapUrl);
    await ready(pageStates);
    assert.equal(dayRequests, 0);
    await pageStates.getByRole("button", { name: "Load the tree-cover hotspot list" }).click();
    await pageStates.locator("button[data-hotspot='1']").waitFor();
    assert.equal(dayRequests, 1);

    mode = "live";
    await pageStates.goto(url + "data/");
    await pageStates.getByRole("link", { name: "Source freshness (JSON)" }).waitFor();
    await pageStates.getByRole("link", { name: "Version manifest (JSON)" }).waitFor();
    const archive = pageStates.waitForResponse(response => response.url().endsWith("/downloads.json") && response.ok());
    await pageStates.route("**/manifest.json", () => assert.fail("The download picker fetched the full manifest"));
    await pageStates.getByRole("button", { name: "Browse daily and monthly downloads" }).click();
    await archive;
    await pageStates.getByRole("link", { name: "Hotspots (CSV)" }).waitFor();
    const readme = pageStates.getByRole("link", { name: "Notice, licence and credits (TXT)" });
    assert.match(await readme.getAttribute("href"), /\/daily\/[^/]+\/README\.txt$/);
    await axe(pageStates, "Data with live downloads");
    await pageStates.goto(url + "methods/");
    await pageStates.getByText("Feed source credits", { exact: true }).click();
    await pageStates.getByText("Contains modified Copernicus Sentinel data 2025–2026.", { exact: true }).waitFor();
    await pageStates.route("**/rights.json", route => route.fulfill({ status: 503 }));
    await pageStates.reload();
    assert.equal(await pageStates.locator("[data-sentinel-credit]").textContent(), "Copernicus Sentinel data.");
    await pageStates.goto(mapUrl);
    await ready(pageStates);
    await pageStates.getByText("Observation rights", { exact: true }).click();
    await pageStates.getByRole("link", { name: "Copernicus Sentinel data.", exact: true }).waitFor();
    assert.equal(await pageStates.locator("[data-map-rights]").getByRole("link", { name: "Data licences and credits" })
      .getAttribute("href"), "/data/#rights");
    await states.context.close();
    console.log("Fire Map publication states, retry, budget gate and downloads passed");

    const offDist = join(root, "without-ground-reports");
    await buildRootSite(offDist, "/published/", "", "1");
    const offSite = await serveDist({ base: "/", directory: offDist, published: () => addressed });
    const off = await browser.newPage();
    try {
      const requests = [];
      off.on("request", request => requests.push(request.url()));
      await off.goto(offSite.url + "fires/?id=" + dossierIds.large);
      await off.getByRole("heading", { level: 1, name: "Fire in Example district" }).waitFor();
      await off.locator(".dossier-id").getByText(dossierIds.large, { exact: true }).waitFor();
      assert.equal(await off.locator(".dossier-ground").count(), 0);
      assert.ok(!requests.some(path => path.endsWith("-ground-reports.json")));
    } finally {
      await off.close();
      await new Promise(resolve => offSite.server.close(resolve));
    }
  } finally {
    await Promise.all([site, data].filter(Boolean).map(({ server }) => new Promise(resolve => server.close(resolve))));
    await rm(root, { recursive: true, force: true });
  }
}
