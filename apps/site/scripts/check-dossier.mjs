import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dossierIds } from "./dossier-fixture.mjs";

const gibs = "https://wvs.earthdata.nasa.gov/";
const availablePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAIklEQVR4nGPk8zNhoAZgooopDKMGEQNGDSIMRg0iDAafQQDdaACw3ptwEgAAAABJRU5ErkJggg==", "base64");
const blankPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAEklEQVR4nGNgGAWjYBSMgsEBAASQAAF14M13AAAAAElFTkSuQmCC", "base64");
const missingPage = "No public fire page is available for this ID. We publish pages for current-season fires and large fires from any season. Detections still appear on the map and in place and season totals.";

async function checkImagery(page, axe, label) {
  const requests = [];
  await page.route(gibs + "**", async route => {
    const request = route.request();
    const { searchParams } = new URL(request.url());
    const layer = searchParams.get("LAYERS");
    requests.push({ layer, day: searchParams.get("TIME"), referer: request.headers().referer });
    if (layer.includes("Bands")) return route.fulfill({ status: 404 });
    return route.fulfill({ contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" },
      body: layer.startsWith("MODIS") ? blankPng : availablePng });
  });
  const before = page.getByRole("region", { name: "Before the first detection" });
  const after = page.getByRole("region", { name: "After the last detection" });
  await before.scrollIntoViewIfNeeded();
  assert.deepEqual(requests, [], "Scrolling to the imagery section starts no image requests");
  const show = before.getByRole("button", { name: "Show VIIRS true colour (NOAA-20)" });
  await show.press("Enter");
  const image = before.getByRole("img", { name: /VIIRS true colour.*6 Nov 2026 UTC/ });
  await image.waitFor();
  assert.equal(await image.getAttribute("referrerpolicy"), "no-referrer");
  assert.deepEqual(requests, [{ layer: "VIIRS_NOAA20_CorrectedReflectance_TrueColor", day: "2026-11-06", referer: undefined }]);
  await before.locator("figcaption:visible")
    .filter({ hasText: "This image shows the area. It cannot prove what burned. Clouds or smoke may hide the ground." })
    .waitFor();
  await page.getByText(/^We acknowledge the use of imagery provided by services from NASA/).waitFor();

  await before.getByRole("button", { name: "Hide VIIRS true colour (NOAA-20)" }).press("Enter");
  assert.equal(await image.count(), 0);
  await show.press("Enter");
  await image.waitFor();
  assert.equal(requests.length, 1, "Showing the same loaded image sends no second request");

  await after.getByRole("button", { name: "Show MODIS true colour (Aqua)" }).click();
  const unavailable = after.getByRole("status").filter({ hasText: "This satellite image is unavailable." });
  await unavailable.waitFor();
  assert.equal(await after.getByRole("img").count(), 0, "An all-black PNG is reported as unavailable");
  await after.getByRole("button", { name: /Show VIIRS false colour/ }).click();
  await unavailable.nth(1).waitFor();
  assert.deepEqual(requests.slice(1).map(({ layer, day }) => [layer, day]), [
    ["MODIS_Aqua_CorrectedReflectance_TrueColor", "2026-11-11"],
    ["VIIRS_NOAA20_CorrectedReflectance_BandsM11-I2-I1", "2026-11-11"],
  ]);
  await axe(page, `dossier imagery loaded and unavailable ${label}`);
}

async function checkOptical(page, requests, axe, label, captures) {
  const details = page.locator(".dossier-optical");
  assert.equal(requests.filter(href => href.includes("/imagery/")).length, 0, "Crops wait for the disclosure");
  await details.locator("summary").press("Enter");
  const imagery = details.getByRole("img", { name: /Copernicus Sentinel-2 L2A satellite image/ });
  await imagery.last().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll(".dossier-optical img")]
    .every(image => image.complete && image.naturalWidth > 0));
  assert.equal(await imagery.count(), 2);
  await details.getByText(/Dry-season leaf fall can look like burning/).waitFor();
  await details.getByRole("img", { name: "Unvalidated burn-scar estimate" }).waitFor();
  assert.match(await details.getByRole("link", { name: "Download imagery evidence (JSON)" }).getAttribute("href"),
    /\/imagery\/[a-f0-9]{64}\.json$/);
  assert.equal(requests.filter(href => href.includes("/imagery/")).length, 4);
  await axe(page, `dossier true-colour crops ${label}`, ".dossier-optical");
  if (captures) await details.screenshot({ path: join(captures, `optical-${label.replace(" ", "-")}.png`), scale: "css" });
}

export async function checkDossier({ browser, axe, sizes, url, checkPublicNotice }) {
  const captures = process.env.SITE_DOSSIER_CAPTURES;
  const opticalCaptures = process.env.SITE_OPTICAL_CAPTURES;
  if (captures) await mkdir(captures, { recursive: true });
  if (opticalCaptures) await mkdir(opticalCaptures, { recursive: true });
  const dossier = url + "fires/";
  for (const [size, viewport] of Object.entries(sizes)) {
    for (const colorScheme of ["light", "dark"]) {
      for (const [name, title] of Object.entries({
        sighting: "Sighting", tracked: "Tracked fire", large: "Large fire", heat: "Persistent heat",
      })) {
        const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
        try {
          const page = await context.newPage();
          await page.clock.setFixedTime(new Date("2026-11-20T00:00:00Z"));
          const requests = [];
          const transfers = [];
          const errors = [];
          page.on("request", request => requests.push(request.url()));
          page.on("requestfinished", request => transfers.push(request.sizes()));
          page.on("pageerror", error => errors.push(error.message));
          const id = dossierIds[name];
          assert.equal((await page.goto(dossier + "?id=" + id)).status(), 200);
          const heading = name === "heat" ? "Persistent heat" : "Fire";
          await page.getByRole("heading", { level: 1, name: `${heading} in Example district` }).waitFor();
          await page.locator(".dossier-id").getByText(id, { exact: true }).waitFor();
          await page.getByText(title, { exact: true }).waitFor();
          assert.equal(await page.locator("meta[name=robots]").getAttribute("content"), "noindex");
          assert.equal(await page.locator("a[href*='/fires/?']").count(), 0);
          await checkPublicNotice(page);
          if (name === "large") {
            const report = page.locator(".dossier-ground");
            await report.getByText("Ground report from Example Agency · Vegetation fire confirmed · verified 30 Jun 2000").waitFor();
            assert.equal(await report.locator("time").getAttribute("datetime"), "2000-06-30");
            assert.ok(await report.getByText("Reported burned area · Under 1 ha").isVisible());
            assert.ok(await report.getByText(/^Each report is the agency’s own statement/).isVisible());
          } else {
            assert.equal(await page.locator(".dossier-ground").count(), 0);
          }
          const settlement = page.getByText("Nearest mapped built-up area", { exact: true });
          assert.equal(await settlement.count(), name === "large" ? 1 : 0);
          if (name === "large") {
            assert.ok(await settlement.locator("..").getByText(/^2 km to under 5 km\./).isVisible());
            assert.match(await page.getByRole("link", { name: "GHSL methods and validation" }).getAttribute("href"),
              /^https:\/\/doi.org\//);
          }
          await page.getByRole("heading", { name: "History and revisions" }).waitFor();
          assert.equal(await page.getByRole("heading", { name: "Pass timeline" }).count(), name === "sighting" ? 0 : 1);
          assert.equal(await page.getByRole("heading", { name: "Apparent progression of detections" }).count(), name === "large" ? 1 : 0);
          assert.equal(await page.getByRole("heading", { name: "Imagery", exact: true }).count(),
            name === "tracked" || name === "large" ? 1 : 0);
          assert.equal(await page.locator(".dossier-optical").count(), name === "large" ? 1 : 0);
          if (name === "tracked") {
            await page.getByRole("button", { name: "Show VIIRS true colour (NOAA-20)" }).first().waitFor();
            assert.ok(await page.getByText("Not seen in 3 expected passes · cloud unknown", { exact: true }).first().isVisible());
          }
          const meteosat = page.getByRole("heading", { name: "Meteosat-9 heat detections" });
          const credit = page.getByText("Contains modified EUMETSAT Meteosat-9 MSG-IODC FRP-PIXEL data 2026.", { exact: true });
          assert.equal(await meteosat.count(), name === "large" ? 1 : 0);
          assert.equal(await credit.count(), name === "large" ? 1 : 0);
          if (name === "large") {
            await page.getByText("3.2–7.4 m/s", { exact: true }).waitFor();
            assert.ok(await page.getByText("Not seen in 2 clear-sky passes", { exact: true }).first().isVisible());
            assert.ok(await page.getByText("Not seen in 1 expected pass · cloudy", { exact: true }).isVisible());
            assert.ok(await page.getByText("Not seen in 1 expected pass · cloud unknown", { exact: true }).isVisible());
            const panel = meteosat.locator("..");
            assert.ok(await panel.getByText("Demonstration", { exact: true }).isVisible());
            assert.ok(await panel.getByText(/3–5 km across.*15 minutes.*Clouds can hide heat/).isVisible());
            assert.ok(await credit.isVisible());
            for (const label of ["LSA SAF product", "CC BY 4.0 licence", "Provider disclaimer", "LSA SAF consortium credits"]) {
              assert.match(await credit.locator("..").getByRole("link", { name: label, exact: true }).getAttribute("href"),
                /^https:\/\//);
            }
            const toggle = panel.locator("summary");
            await toggle.press("Enter");
            const readings = panel.getByRole("table");
            assert.equal(await readings.getByRole("row").count(), 49);
            assert.equal(await readings.getByRole("cell", { name: "49", exact: true }).count(), 1);
            assert.equal(await page.getByRole("row").filter({ hasText: /NOAA-20.*49/ }).count(), 0);
            await axe(page, `dossier Meteosat readings ${size} ${colorScheme}`, ".dossier-meteosat");
            if (captures) {
              await panel.evaluate(node => node.scrollIntoView({ block: "start" }));
              await page.screenshot({ path: join(captures, `meteosat-${size}-${colorScheme}.png`), scale: "css" });
            }
            await toggle.press("Enter");
          }
          if (name === "tracked") await page.getByText("No weather summary is available for this revision.").waitFor();
          if (name === "large") {
            await page.getByText(/^Source: ERA5-Land reanalysis.*Contains modified Copernicus/).waitFor();
          }
          if (name === "heat") assert.equal(await page.getByRole("heading", { name: "Satellites cannot tell how a fire started" }).count(), 0);
          await page.waitForLoadState("networkidle");
          assert.equal(await page.locator("canvas").count(), 0);
          assert.deepEqual(requests.filter(href => /maplibre|outline\.geojson/.test(href)), [],
            "The first view defers MapLibre and needs no separate outline request");
          assert.ok(requests.every(href => !href.startsWith(gibs)), "The first view sends no requests to GIBS");
          assert.equal(requests.filter(href => href.endsWith("/summary.json")).length, 1);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Dossier has no page overflow");
          const wire = async () => (await Promise.all(transfers)).reduce((sum, size) =>
            sum + size.responseHeadersSize + size.responseBodySize, 0);
          const initial = await wire();
          assert.ok(initial <= 250_000, `Dossier initial transfer was ${initial} bytes`);
          await axe(page, `dossier ${name} ${size} ${colorScheme}`);
          if (captures) await page.screenshot({ path: join(captures, `${name}-${size}-${colorScheme}.png`), fullPage: true, scale: "css" });

          if (name === "large") {
            const picker = page.getByLabel("Choose a pass");
            const shape = page.locator(".dossier-outline-shape");
            const initialPath = await shape.getAttribute("d");
            await picker.selectOption({ index: 0 });
            assert.notEqual(await shape.getAttribute("d"), initialPath, "The picker changes the static outline");
            const open = page.getByRole("button", { name: "Open interactive map" });
            await picker.focus();
            await page.keyboard.press("Tab");
            assert.ok(await open.evaluate(button => button === document.activeElement));
            await page.keyboard.press("Enter");
            await page.getByRole("button", { name: "Show static outline" }).waitFor();
            assert.ok(await page.locator(".maplibregl-canvas").isVisible());
            await page.getByRole("button", { name: "Zoom in", exact: true }).press("Enter");
            await page.waitForLoadState("networkidle");
            const interactive = await wire();
            assert.ok(interactive <= 650_000, `Dossier with map transferred ${interactive} bytes`);
            assert.ok(requests.every(href => !href.startsWith(gibs)), "Opening the map still sends no requests to GIBS");
            await axe(page, `dossier interactive map ${size} ${colorScheme}`);
            await page.getByRole("button", { name: "Show static outline" }).press("Enter");
            assert.ok(await shape.isVisible());
            assert.equal(await page.locator("canvas").count(), 0);
            console.log(`Dossier ${size} ${colorScheme}: ${initial} B initial, ${interactive} B with map`);
            await checkImagery(page, axe, `${size} ${colorScheme}`);
            await checkOptical(page, requests, axe, `${size} ${colorScheme}`, opticalCaptures);
          }
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      }
    }
  }

  const page = await browser.newPage();
  try {
    for (const path of ["", "map/", "places/", "places/?place=demo-state-999%2Fdemo-district-9999", "season/"]) {
      await page.goto(url + path);
      // Portal pages may link to the fire directory or to published fire pages, never to other event URLs.
      for (const href of await page.locator("a[href*='/fires/']").evaluateAll(links => links.map(link => link.href))) {
        const target = new URL(href);
        assert.equal(target.pathname, "/fires/", `${path || "Home"} links only to the fire pages route`);
        const id = target.searchParams.get("id");
        assert.ok(id === null || /^IN-\d{4}-[A-Z0-9]+$/.test(id), `${path || "Home"} links to a published fire ID`);
      }
    }
    await page.goto(dossier + "?id=" + dossierIds.alias);
    await page.getByText("The record you requested was merged into this one.").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("id"), dossierIds.large);
    await page.goto(dossier + "?id=" + dossierIds.archive);
    await page.getByText("Pass details are unavailable for this revision.").waitFor();
    assert.ok(await page.getByRole("img", { name: "Combined VIIRS outline" }).isVisible());
    await page.getByText("No satellite imagery is available for this record.").waitFor();
    await page.goto(dossier + "?id=" + dossierIds.absent);
    await page.getByRole("status").filter({ hasText: missingPage }).waitFor();
    const deepLink = dossier + dossierIds.absent;
    // The static host serves the built fallback at the originally requested URL.
    await page.route(deepLink, async route => route.fulfill({ response: await page.request.get(url + "404.html"), status: 404 }));
    await page.goto(deepLink, { waitUntil: "commit" });
    await page.getByRole("status").filter({ hasText: missingPage }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("id"), dossierIds.absent);
    await page.goto(dossier + "?id=" + dossierIds.retired);
    await page.getByText("The dossier could not load. Try again in a moment.").waitFor();

    let checkpoints = 0;
    await page.route("**/events/latest.json", route => {
      if (++checkpoints > 1) return route.continue();
      return route.fulfill({
        headers: { "Access-Control-Allow-Origin": new URL(url).origin },
        json: { events: { schema_version: 1, id_index: `v/${"e".repeat(64)}/events/id/` } },
      });
    });
    await page.goto(dossier + "?id=" + dossierIds.large);
    await page.getByRole("heading", { name: /Fire in Example district/, level: 1 }).waitFor();
    assert.equal(checkpoints, 2, "A pruned shard without CORS refreshes the pinned checkpoint once");
    await page.unroute("**/events/latest.json");

    await page.goto(dossier + "?id=../../map/");
    await page.getByRole("status").filter({ hasText: missingPage }).waitFor();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("dialog");
    const field = search.getByRole("combobox", { name: "Place name or fire ID" });
    await field.fill(dossierIds.large);
    await search.getByRole("option", { name: new RegExp(dossierIds.large) }).waitFor();
    await field.fill(dossierIds.absent);
    await search.getByRole("status").filter({ hasText: "No matching fire ID." }).waitFor();
    assert.equal(await search.getByRole("option").count(), 0, "Search gives no link for an unpublished event ID");

    await page.clock.setFixedTime(new Date("2026-11-09T10:00:00Z"));
    await page.goto(dossier + "?id=" + dossierIds.tracked);
    const pending = page.getByRole("region", { name: "After the last detection" });
    await pending.getByText("You can request images after this date has ended in UTC.").waitFor();
    assert.equal(await pending.getByRole("button").count(), 0);
    await page.clock.setFixedTime(new Date("2026-11-10T00:00:00Z"));
    await page.reload();
    await pending.getByRole("button", { name: "Show VIIRS true colour (NOAA-20)" }).waitFor();

    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(dossier + "?id=" + dossierIds.large);
    await page.getByLabel("Choose a pass").waitFor();
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320), "Dossier reflows at 320px and 200% text");
  } finally {
    await page.close();
  }
}
