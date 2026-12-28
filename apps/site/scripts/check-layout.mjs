import assert from "node:assert/strict";
import { fixtureTime } from "./fire-map-fixture.mjs";
import { dossierIds } from "./dossier-fixture.mjs";
import { starter } from "./check-map-facts.mjs";

const state = "places/?place=demo-state-999", district = state + "/demo-district-9999";
const fire = "fires/?id=" + dossierIds.large;

/** What a mark holds, what a small screen shows, and what happens while a page loads or when a part of it does not. */
export async function checkLayout({ open, url, axe, mapReady, sizes, only }) {
  const start = starter({ open, url, mapReady });
  const words = async locator => (await locator.innerText()).replace(/\s+/g, " ");

  /** One mark can stand for several fires. Each has a row, and the numbers add up. */
  async function severalFires() {
    const { page, part, change, fail, go, button, heading, done } = await start("");
    // Hotspots 1 and 2 belong to one fire, 3 to another, and 5 to none.
    await change("fire-groups.json", data => {
      Object.assign(data.groups[0], { members: ["1", "2", "3", "5"], hotspots: 4 });
      data.groups[1].members = data.groups[2].members = [];
    });
    const both = { 1: dossierIds.tracked, 2: dossierIds.tracked, 3: dossierIds.large };
    await page.route("**/hotspot-events.json", route => route.fulfill({ json: both }));
    await go("?hotspot=1");
    await heading("Possible fires in Demo District");
    const list = part("behind"), rows = list.getByRole("link");
    await list.getByRole("heading", { name: "2 possible fires in this mark" }).waitFor();
    assert.deepEqual((await rows.allInnerTexts()).map(row => row.replace(/\s+/g, " ").trim()),
      ["Demo District Last seen 1 hour ago 2", "Demo District Last seen 12 hours ago 1"]);
    assert.ok((await rows.first().getAttribute("href")).endsWith(dossierIds.tracked));
    assert.ok((await rows.nth(1).getAttribute("href")).endsWith(dossierIds.large));
    assert.match(await words(part("behind-sum")), /^4 hotspots in the last 7 days: 3 in these fires and 1 in no fire record\. A fire can reach outside this mark/);
    assert.match(await words(part("facts")), /Hotspots 4, 2 in the last 24 hours/, "The number on the mark is explained too");
    assert.equal(await part("fire").isVisible(), false, "One link cannot stand for two fires");
    await axe(page, "several fires in a mark", "[data-group-view]");
    await rows.nth(1).press("Enter");
    await page.locator("[data-fire-board] [data-headline]").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("fire"), dossierIds.large);
    await part("fire-back").press("Enter");
    await rows.nth(1).waitFor();
    assert.ok(await rows.nth(1).evaluate(element => element === document.activeElement));

    // Without the list of records the page says so, and asks again.
    await page.unroute("**/hotspot-events.json");
    await fail("hotspot-events.json");
    await go("?window=7d&hotspot=1");
    await heading("Possible fire in Demo District");
    await page.getByText("Couldn’t check if this mark holds several fires.").waitFor();
    assert.equal(await part("fire").isVisible(), true, "The record that the mark names is still there");
    await page.unroute("**/hotspot-events.json");
    await page.route("**/hotspot-events.json", route => route.fulfill({ json: both }));
    await part("group-view").getByRole("button", { name: "Try again" }).press("Enter");
    await rows.nth(1).waitFor();
    assert.equal(await list.getByRole("heading").evaluate(node => node === document.activeElement), true, "The keyboard goes on from the list");
    assert.match(await words(part("facts")), /Hotspots 4 /);

    // One fire has no list.
    await page.unroute("**/hotspot-events.json");
    await go("?window=7d&hotspot=1");
    await part("fire").waitFor();
    assert.equal(await list.isVisible(), false);
    await heading("Possible fire in Demo District");
    await button("Back to the map").press("Enter");
    await done();
  }

  /** The position of a mark goes to another app or person, and only when the reader asks. */
  async function sharing() {
    const { page, part, go, done } = await start("?hotspot=2", { permissions: ["clipboard-read", "clipboard-write"] });
    const row = part("group-position"), copied = () => page.evaluate(() => navigator.clipboard.readText());
    await row.waitFor();
    assert.match(await words(row), /^22\.5100, 78\.4800 Copy Share Open in maps$/);
    assert.match(await row.getByRole("link", { name: "Open in maps" }).getAttribute("href"), /22\.5100(,|%2C)78\.4800/);
    await row.getByRole("button", { name: "Copy" }).press("Enter");
    await row.getByText("Position copied.").waitFor();
    assert.equal(await copied(), "22.5100, 78.4800");
    // This browser has no share sheet, so the details go to the clipboard.
    await page.evaluate(() => { navigator.share = undefined; });
    await row.getByRole("button", { name: "Share" }).press("Enter");
    await row.getByText("Details and link copied.").waitFor();
    assert.match(await copied(), /^Possible fire in Demo District, Demo State\. Last seen by satellite 14 Apr 2026, 13:30 IST\. Not confirmed\. Position 22\.5100, 78\.4800\. http.*\/\?hotspot=2$/);
    // A mark with a record shares the page that stays.
    await go("?window=7d&hotspot=1");
    await part("fire").waitFor();
    await page.evaluate(() => { navigator.share = undefined; });
    await row.getByRole("button", { name: "Share" }).press("Enter");
    await row.getByText("Details and link copied.").waitFor();
    assert.ok((await copied()).endsWith(dossierIds.tracked));
    await done();
  }

  /** On a phone the filters are a sheet with its buttons in view, and the keyboard stays inside it. */
  async function sheet() {
    for (const viewport of [sizes.phone, { width: 320, height: 568 }]) {
      const { page, part, button, done } = await start("", { viewport, hasTouch: true });
      const filters = page.getByRole("dialog", { name: "Filters" }), opener = button("Filters");
      const focused = () => page.evaluate(() => document.activeElement.getAttribute("name") ?? document.activeElement.textContent.trim());
      await opener.press("Enter");
      await filters.getByText(/^\d+ of \d+ marks shown, \d+ possible fires?\./).waitFor();
      assert.equal(await focused(), "state", "The first field has the focus");
      const box = await filters.boundingBox();
      assert.equal(Math.round(box.y + box.height), viewport.height);
      assert.ok(box.height >= Math.min(480, viewport.height * .8), `The sheet is only ${box.height} px high`);
      const inView = async name => {
        const at = await filters.getByRole("button", { name }).boundingBox();
        return at.y >= box.y && at.y + at.height <= viewport.height;
      };
      for (const name of ["Clear all", "Copy link", "Done"]) assert.ok(await inView(name), `${name} is in view`);
      await filters.evaluate(node => node.scrollTo(0, node.scrollHeight));
      for (const name of ["Clear all", "Copy link", "Done"]) assert.ok(await inView(name), `${name} stays in view`);
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press("Tab");
        assert.ok(await page.evaluate(() => document.activeElement === document.body || Boolean(document.activeElement.closest("[data-filters]"))),
          `Tab ${i + 1} reached ${await focused()} behind the sheet`);
      }
      await axe(page, "filter sheet", "[data-filters]");
      await filters.getByRole("button", { name: "Done" }).press("Enter");
      assert.equal(await filters.isVisible(), false);
      assert.equal(await opener.evaluate(node => node === document.activeElement), true, "The focus goes back to its button");
      await opener.press("Enter");
      await page.keyboard.press("Escape");
      assert.equal(await filters.isVisible(), false);
      await opener.press("Enter");
      await page.touchscreen.tap(viewport.width / 2, 20);
      await filters.waitFor({ state: "hidden" });
      await part("filters-button").tap();
      await filters.waitFor();
      await done();
    }
  }

  /** Layers holds only what the map draws, and is the same kind of sheet. The kind of land sits beside the count. */
  async function layers() {
    for (const viewport of [sizes.phone, { width: 320, height: 568 }]) {
      const { page, part, count, button, address, done } = await start("", { viewport, hasTouch: true });
      const sheet = page.getByRole("dialog", { name: "Layers" }), opener = button("Layers");
      await opener.press("Enter");
      await sheet.waitFor();
      assert.equal(await sheet.getByRole("radio").count(), 0);
      assert.deepEqual(await sheet.getByRole("checkbox").evaluateAll(boxes => boxes.map(box => box.name)), ["steady", "trees", "districts", "alerts"]);
      const box = await sheet.boundingBox();
      assert.equal(Math.round(box.y + box.height), viewport.height, "The sheet sits at the bottom");
      const last = await sheet.getByRole("button", { name: "Done" }).boundingBox();
      assert.ok(last.height >= 44 && last.y + last.height <= viewport.height, "Done is in view");
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press("Tab");
        assert.ok(await page.evaluate(() => document.activeElement === document.body || Boolean(document.activeElement.closest("[data-layers]"))), "The keyboard stays inside");
      }
      await axe(page, "layer sheet", "[data-layers]");
      await sheet.getByRole("button", { name: "Done" }).press("Enter");
      assert.equal(await sheet.isVisible(), false);
      assert.equal(await opener.evaluate(node => node === document.activeElement), true, "The focus goes back to its button");
      await opener.press("Enter");
      await page.keyboard.press("Escape");
      assert.equal(await sheet.isVisible(), false);
      assert.equal(await opener.evaluate(node => node === document.activeElement), true);

      const before = await count.innerText();
      await part("swap").press("Enter");
      await page.getByText("hotspots on other land", { exact: true }).waitFor();
      assert.equal(await part("name").evaluate(node => node === document.activeElement), true, "The keyboard goes on from the place");
      assert.match(address(), /land=other/);
      await part("swap").press("Enter");
      await page.getByText("hotspots in forest or tree cover", { exact: true }).waitFor();
      assert.equal(await count.innerText(), before);
      await done();
    }
  }

  /** The key says what a mark is, and names tree cover only where the map draws it. */
  async function key() {
    for (const width of [390, 320]) {
      const { page, part, button, done } = await start("", { viewport: { width, height: 700 } });
      const legend = part("legend");
      const zoom = () => page.waitForLoadState("networkidle");
      await zoom();
      assert.match(await words(legend), /Tree cover.*A mark can hold several hotspots/, `All of India shows tree cover at ${width} px`);
      await button("Zoom out").press("Enter");
      await legend.getByText("Tree cover").waitFor({ state: "detached" });
      await button("Zoom in").press("Enter");
      await legend.getByText("Tree cover").waitFor();
      await button("Season").press("Enter");
      assert.doesNotMatch(await words(legend), /can hold several/, "The season has no marks");
      await done();
    }
  }

  /** None is not the same as no fire. */
  async function caution() {
    const { page, part, done } = await start("");
    for (const path of ["places/?place=quiet-territory-98"]) {
      await page.goto(url + path);
      await part("count").waitFor();
      assert.equal(await part("count").innerText(), "0");
      assert.equal(await part("caution").innerText(), "This does not rule out fire.");
    }
    await page.goto(url + state);
    await part("count").waitFor();
    assert.notEqual(await part("count").innerText(), "0");
    assert.equal(await part("caution").isVisible(), false);
    // The reasons why counts differ are one link away.
    await page.getByRole("link", { name: "Why numbers differ" }).click();
    const reasons = page.locator("#numbers");
    await reasons.waitFor();
    await page.waitForFunction(() => { const { top } = document.querySelector("#numbers").getBoundingClientRect(); return top > -40 && top < innerHeight; });
    for (const name of ["Our two season totals", "NASA and the Forest Survey of India (FSI)", "A state’s own count", "Points with no state"]) {
      assert.ok(await reasons.getByText(name, { exact: true }).isVisible());
    }
    await done();
  }

  /** Nothing in view moves far while a page loads on a slow line. */
  async function still() {
    const paths = { map: "", week: "?window=7d", states: "places/", state, district, fires: "fires/", fire, large: "large-fires/", season: "season/", data: "data/" };
    for (const viewport of [sizes.phone, sizes.desktop]) {
      for (const [name, path] of Object.entries(paths)) {
        const { page, close } = await open("404.html", { viewport }, "h1");
        await page.addInitScript(() => {
          window.moved = 0;
          new PerformanceObserver(list => { for (const shift of list.getEntries()) if (!shift.hadRecentInput) window.moved += shift.value; })
            .observe({ type: "layout-shift", buffered: true });
        });
        // Every file waits a little longer than the one before it, so each part of the page comes on its own.
        let asked = 0;
        await page.route("**/published/**", async route => {
          await new Promise(resolve => setTimeout(resolve, 120 + 25 * Math.min(12, asked++)));
          await route.continue().catch(() => { /* The page closed. */ });
        });
        await page.goto(url + path);
        await page.waitForLoadState("networkidle");
        const moved = await page.evaluate(() => window.moved);
        assert.ok(moved < .05, `${name} moves ${moved.toFixed(3)} at ${viewport.width} px`);
        await close();
      }
    }
  }

  /** A part that did not load can be asked for again, without a new page. */
  async function again() {
    const { page, part, fail, done } = await start("");
    const retry = async (text, came) => {
      const box = page.locator(".again").filter({ hasText: text });
      await box.waitFor();
      await page.unroute("**/published/**");
      await box.getByRole("button", { name: "Try again" }).press("Enter");
      await came.waitFor();
      assert.equal(await box.isVisible(), false);
      assert.equal(await came.getByRole("heading", { level: 2 }).evaluate(node => node === document.activeElement), true, `The focus follows: ${text}`);
    };
    const without = file => page.route("**/published/**", route => route.request().url().includes(file) ? route.fulfill({ status: 503 }) : route.fallback());

    await without("forecast/index.json");
    await page.goto(url + district);
    await retry("Couldn’t load the forecast.", part("forecast"));
    assert.equal(await part("forecast-line").isVisible(), true);
    await without("official-alerts.json");
    await page.goto(url + state);
    await retry("Couldn’t check for official pre-fire alerts.", part("official"));
    await without("hospitals/latest.json");
    await page.goto(url + fire);
    await retry("Couldn’t load the hospitals nearby.", part("hospitals"));
    // Without the pointer the site shows no hospitals, and says nothing about them.
    await page.route("**/hospitals/latest.json", route => route.fulfill({ status: 404 }));
    await page.reload();
    await page.locator("[data-weather-section] summary").waitFor();
    await page.locator("[data-weather-section] summary").press("Enter");
    await part("forecast").waitFor();
    assert.equal(await page.getByText("Couldn’t load the hospitals nearby.").isVisible(), false);
    await page.unroute("**/hospitals/latest.json");

    // The map: the forecast in the panel, and the map itself.
    await without("forecast/index.json");
    await page.goto(url + "#place=999-9999");
    await part("weather").getByText("Couldn’t load the forecast.").waitFor();
    await page.unroute("**/published/**");
    await part("weather").getByRole("button", { name: "Try again" }).press("Enter");
    await part("weather").getByText(/Wind up to/).waitFor();
    for (const [path, lists] of [["", "numbers and lists"], ["large-fires/", "numbers and lists"]]) {
      await fail("basemap/india/latest.json");
      // The browser keeps the last list of pictures, so take that away too.
      await page.evaluate(() => localStorage.clear());
      await page.goto("about:blank");
      await page.goto(url + path);
      await page.locator(mapReady).waitFor();
      await part("trouble").getByText(`Part of the map could not load. The ${lists} still work.`).waitFor();
      await page.unroute("**/basemap/india/latest.json");
      const borders = page.waitForResponse(response => response.url().endsWith("base.pmtiles") && response.ok());
      await part("trouble-retry").press("Enter");
      await borders;
      assert.equal(await part("trouble").isVisible(), false);
    }
    await fail("labels.json");
    await page.reload();
    await part("trouble").getByText("Part of the map could not load. The numbers and lists still work.").waitFor();
    await page.unroute("**/labels.json");
    const names = page.waitForResponse(response => response.url().endsWith("labels.json") && response.ok());
    await part("trouble-retry").press("Enter");
    await names;
    assert.equal(await part("trouble").isVisible(), false);

    // The months of each state.
    await fail("basemap/india/latest.json");
    await page.route("**/areas/state/**", route => route.fulfill({ status: 503 }));
    await page.goto(url + "season/");
    await part("count").waitFor();
    await part("busiest").scrollIntoViewIfNeeded();
    const months = page.locator(".again").filter({ hasText: "Couldn’t load the months." });
    await months.waitFor();
    await page.unroute("**/areas/state/**");
    await page.unroute("**/basemap/india/latest.json");
    await months.getByRole("button", { name: "Try again" }).press("Enter");
    await page.getByRole("heading", { name: "April" }).waitFor();
    await done();
  }

  /** On a wall the number, five places, the date, the key and the age of old data are always in view. */
  async function tvParts() {
    for (const [width, height] of [[1920, 1080], [1366, 768], [1280, 720]]) {
      const { page, part, change, done } = await start("", { viewport: { width, height } });
      await page.addInitScript(() => {
        window.moved = 0;
        new PerformanceObserver(list => { for (const shift of list.getEntries()) window.moved += shift.value; }).observe({ type: "layout-shift", buffered: true });
      });
      await change("india/summary.json", data => {
        for (const rows of Object.values(data.top_districts)) {
          const [[place]] = rows;
          rows.splice(0, rows.length, ...[6, 5, 4, 3, 2, 1].map(count => [{ ...place, name: `${"Long Name ".repeat(count)}District` }, count]));
        }
      });
      for (const [query, late] of [["?tv=1", 0], ["?tv=1&window=7d", 0], ["?tv=1&window=season", 0], ["?tv=1&window=season", 5]]) {
        const name = `${query}, ${late} hours late, at ${width} px`;
        await page.clock.setFixedTime(new Date(+fixtureTime + late * 3_600_000));
        await page.goto("about:blank");
        await page.goto(url + query);
        await page.locator(mapReady).waitFor();
        const rows = part("rows").locator("li");
        await rows.nth(5).waitFor();
        await page.waitForTimeout(600);
        const foot = (await page.locator(".foot").boundingBox()).y;
        for (const item of [part("count"), part("cutoff").first(), rows.nth(5), ...late ? [part("delay")] : []]) {
          const { y, height: tall } = await item.boundingBox();
          assert.ok(y >= 0 && y + tall <= foot + 1, `${name}: ${await item.innerText()} ends at ${y + tall}, above ${foot}`);
        }
        const key = await part("legend").boundingBox();
        assert.ok(key.y > 0 && key.y + key.height <= height, `${name}: the key`);
        const moved = await page.evaluate(() => window.moved);
        assert.ok(moved < .05, `${name} moves ${moved.toFixed(3)}`);
        // A part shows as a whole or not at all.
        const [box, daily] = [await part("place-view").boundingBox(), await part("daily").boundingBox()];
        if (daily && daily.x < box.x + box.width) assert.ok(daily.y + daily.height <= foot + 1, `${name}: the days are cut`);
      }
      await done();
    }
  }

  // A name runs one of them alone.
  const checks = { severalFires, sharing, sheet, layers, key, caution, still, tvParts, again };
  for (const [name, check] of Object.entries(checks)) if (!only || only === name) await check();
}
