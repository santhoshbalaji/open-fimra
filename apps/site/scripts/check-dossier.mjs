import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dossierIds } from "./dossier-fixture.mjs";

export async function checkDossier({ browser, axe, sizes, url, checkPublicNotice }) {
  const captures = process.env.SITE_DOSSIER_CAPTURES;
  if (captures) await mkdir(captures, { recursive: true });
  const dossier = url + "fires/";
  for (const [size, viewport] of Object.entries(sizes)) {
    for (const colorScheme of ["light", "dark"]) {
      for (const [name, title] of Object.entries({
        sighting: "Sighting", tracked: "Tracked fire", large: "Large fire", heat: "Persistent heat",
      })) {
        const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
        try {
          const page = await context.newPage();
          const requests = [];
          const transfers = [];
          const errors = [];
          page.on("request", request => requests.push(request.url()));
          page.on("requestfinished", request => transfers.push(request.sizes()));
          page.on("pageerror", error => errors.push(error.message));
          const id = dossierIds[name];
          assert.equal((await page.goto(dossier + "?id=" + id)).status(), 200);
          const heading = name === "heat" ? "Persistent heat" : "Fire";
          await page.getByRole("heading", { level: 1, name: `${heading} in Example district · ${id}` }).waitFor();
          await page.getByText(title, { exact: true }).waitFor();
          assert.equal(await page.locator("meta[name=robots]").getAttribute("content"), "noindex");
          assert.equal(await page.locator("a[href*='/fires/?']").count(), 0);
          await checkPublicNotice(page);
          assert.ok(await page.getByText("No agency ground report has been shared.").isVisible());
          await page.getByRole("heading", { name: "History and revisions" }).waitFor();
          assert.equal(await page.getByRole("heading", { name: "Pass timeline" }).count(), name === "sighting" ? 0 : 1);
          assert.equal(await page.getByRole("heading", { name: "Apparent progression of detections" }).count(), name === "large" ? 1 : 0);
          const meteosat = page.getByRole("heading", { name: "Meteosat-9 heat detections" });
          const credit = page.getByText("Contains modified EUMETSAT Meteosat-9 MSG-IODC FRP-PIXEL data 2026.", { exact: true });
          assert.equal(await meteosat.count(), name === "large" ? 1 : 0);
          assert.equal(await credit.count(), name === "large" ? 1 : 0);
          if (name === "large") {
            await page.getByText("3.2–7.4 m/s", { exact: true }).waitFor();
            assert.ok(await page.getByText("Not seen in 3 expected passes · cloud unknown", { exact: true }).first().isVisible());
            const panel = meteosat.locator("..");
            assert.ok(await panel.getByText("Demonstration", { exact: true }).isVisible());
            assert.ok(await panel.getByText(/3–5 km across.*15 minutes.*Clouds can hide heat/).isVisible());
            assert.ok(await credit.isVisible());
            for (const label of ["LSA SAF product", "CC BY 4.0 licence", "Provider disclaimer", "LSA SAF consortium credits"]) {
              assert.match(await page.getByRole("link", { name: label, exact: true }).getAttribute("href"), /^https:\/\//);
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
          if (name === "heat") assert.equal(await page.getByRole("heading", { name: "Satellites cannot tell how a fire started" }).count(), 0);
          await page.waitForLoadState("networkidle");
          assert.equal(await page.locator("canvas").count(), 0);
          assert.deepEqual(requests.filter(href => /maplibre|outline\.geojson/.test(href)), [],
            "The first view defers MapLibre and needs no separate outline request");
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
            await axe(page, `dossier interactive map ${size} ${colorScheme}`);
            await page.getByRole("button", { name: "Show static outline" }).press("Enter");
            assert.ok(await shape.isVisible());
            assert.equal(await page.locator("canvas").count(), 0);
            console.log(`Dossier ${size} ${colorScheme}: ${initial} B initial, ${interactive} B with map`);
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
    for (const path of ["", "map/"]) {
      const html = await (await page.request.get(url + path)).text();
      assert.doesNotMatch(html, /href="[^"]*\/fires\//, "The enabled dossier stays unlinked");
    }
    await page.goto(dossier + "?id=" + dossierIds.alias);
    await page.getByText("The record you requested was merged into this one.").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("id"), dossierIds.large);
    await page.goto(dossier + "?id=" + dossierIds.archive);
    await page.getByText("Pass details are unavailable for this revision.").waitFor();
    assert.ok(await page.getByRole("img", { name: "Combined VIIRS outline" }).isVisible());
    await page.goto(dossier + "?id=" + dossierIds.absent);
    await page.getByText("No public record was found for this event ID.").waitFor();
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
    await page.getByText("This event ID is invalid.").waitFor();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Place name or fire ID" }).fill(dossierIds.large);
    const search = page.getByRole("dialog");
    await search.getByRole("status").filter({ hasText: /No places found|Place search is unavailable/ }).waitFor();
    assert.equal(await search.getByRole("option").count(), 0, "Search gives no link for a known event ID");

    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(dossier + "?id=" + dossierIds.large);
    await page.getByLabel("Choose a pass").waitFor();
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320), "Dossier reflows at 320px and 200% text");
  } finally {
    await page.close();
  }
}
