import assert from "node:assert/strict";
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";
import { publishNewer, slowHost } from "./slow-host.mjs";

const slow = "The data is slow to load. We keep trying.";
const mapReady = "[data-stage][data-ready]";
const place = "places/?place=demo-state-999", district = place + "/demo-district-9999";

/** A slow, hanging or failing data host must never leave a page without a map, a word or a way on. */
export async function checkSlow({ sizes, ...options }) {
  // Most of the time goes into waiting, so the sizes run side by side. Each has a data host of its own.
  const runs = await Promise.allSettled(Object.entries(sizes).map(([name, viewport]) => checkSize({ ...options, name, viewport })));
  for (const { reason } of runs) if (reason) throw reason;
}

async function checkSize({ browser, directory, published, captures, name: size, viewport }) {
  const root = `${published}-slow-${size}`;
  await rm(root, { recursive: true, force: true });
  await cp(published, root, { recursive: true });
  const host = await slowHost(directory, root);
  if (captures) await mkdir(captures, { recursive: true });

  async function start(options = {}) {
    const context = await browser.newContext({ viewport, reducedMotion: "reduce", ...options });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(fixtureTime));
    await page.addInitScript(() => {
      window.moved = 0;
      new PerformanceObserver(list => { for (const shift of list.getEntries()) window.moved += shift.value; }).observe({ type: "layout-shift", buffered: true });
    });
    const part = name => page.locator(`[data-${name}]`).filter({ visible: true }).first();
    const still = async name => {
      const moved = await page.evaluate(() => window.moved);
      assert.ok(moved < .05, `${name} moves ${moved.toFixed(3)}`);
    };
    const picture = async name => { if (captures) await page.screenshot({ path: join(captures, `${name}-${page.viewportSize().width}.png`) }); };
    return { page, part, still, picture, go: async path => { await page.goto("about:blank"); await page.goto(host.url + path); },
      done: async () => { assert.deepEqual(errors, []); await context.close(); } };
  }

  /** The map stands without any data. The words come after four seconds, and nothing jumps. */
  async function firstVisit() {
    const { page, part, still, picture, go, done } = await start();
    host.set({ wait: Infinity });
    await go("");
    await page.locator(mapReady).waitFor({ timeout: 15_000 });
    assert.match(await part("loading").innerText(), /^Loading hotspots…$|^The data is slow/);
    await page.getByText(slow).waitFor();
    await still("The word about slow data");
    await picture("1-map-first-visit-slow");
    assert.equal(host.asked.length, new Set(host.asked).size, "Nothing is asked for twice at once");
    host.set({});
    await part("count").waitFor({ timeout: 40_000 });
    assert.equal(await part("count").innerText(), "1,023");
    assert.equal(await page.locator("[data-delay]").isVisible(), false);
    await done();
  }

  async function largeDirectory() {
    const { page, part, go, done } = await start({ colorScheme: "dark" });
    host.set({ wait: Infinity, only: "-directory.json" });
    await go("?window=7d");
    await part("count").waitFor();
    const mode = page.getByRole("group", { name: "Map view" });
    await mode.getByRole("button", { name: "Large fires" }).press("Enter");
    await part("loading-fires").getByText(slow).waitFor();
    const filters = page.getByRole("button", { name: "Filters", exact: true });
    await filters.press("Enter");
    await page.getByRole("combobox", { name: "State" }).selectOption("999");
    await page.getByRole("button", { name: "Done", exact: true }).filter({ visible: true }).press("Enter");
    await mode.getByRole("button", { name: "All hotspots" }).press("Enter");
    await part("count").waitFor();
    assert.equal(new URL(page.url()).hash, "#place=999");
    host.set({});
    await mode.getByRole("button", { name: "Large fires" }).press("Enter");
    await part("large-count").waitFor();
    assert.equal(await part("large-count").innerText(), "0", "The directory shows an empty week after recovering");
    await done();
  }

  /** The address still decides where the map goes, whichever of the map and the data comes first. */
  async function addresses() {
    const { page, part, go, done } = await start();
    const view = () => page.evaluate(() => new URL(location.href).searchParams.get("view"));
    for (const wait of [0, 3_000]) {
      host.set({ wait: 0 });
      await go("");
      await part("count").waitFor();
      await page.evaluate(() => localStorage.clear());
      host.set({ wait, only: "fire-groups" });
      for (const [path, words, kept] of [["?hotspot=1", "Possible fire in Demo District", "hotspot"], ["?alert=100000001", "Official pre-fire alert", "alert"],
        ["?window=7d#place=999-9999", "Demo District", "window"]]) {
        await page.evaluate(() => localStorage.clear());
        await go(path);
        await page.locator(mapReady).waitFor();
        await page.getByRole("heading", { level: 1, name: words, exact: true }).filter({ visible: true }).waitFor();
        await part("zoom=in").waitFor();
        assert.ok(new URL(page.url()).searchParams.has(kept), `${path} stays in the address with ${wait} ms`);
        assert.equal(await view(), null);
        if (path.includes("place")) assert.equal(new URL(page.url()).hash, "#place=999-9999");
      }
      await go("?view=78.3800,22.4600,10.00");
      await part("count").waitFor();
      await part("zoom=in").waitFor();
      assert.equal(await view(), "78.3800,22.4600,10.00", `A view stays with ${wait} ms`);
    }
    await done();
  }

  /** After a quick visit, a slow host gets the last publication, with its own time, until the newest has come. */
  async function lastPublication() {
    const { page, part, still, picture, go, done } = await start();
    host.set({});
    for (const path of ["", place, "large-fires/"]) {
      await go(path);
      await part(path === "large-fires/" ? "large-count" : "count").waitFor();
    }
    await page.waitForFunction(() => localStorage.getItem("fimra-last-map"));
    await publishNewer(root, .5);
    await page.clock.setFixedTime(new Date(+fixtureTime + 1.5 * 3_600_000));
    host.set({ wait: 18_000, only: "latest.json" });
    await go("");
    await part("count").waitFor({ timeout: 16_000 });
    // From here on, the numbers never leave the page, also when the newer ones are slow.
    host.set({ wait: 4_000, only: "summary.json" });
    await page.evaluate(() => {
      window.gone = 0;
      const count = document.querySelector("[data-count]");
      const look = () => { if (!count.getClientRects().length) window.gone++; requestAnimationFrame(look); };
      look();
    });
    assert.equal(await part("delay").innerText(), "Still looking for newer data. This is 1 hour old.");
    assert.match(await part("cutoff").innerText(), /15:30 IST/, "The time of the data on the page");
    await still("The last publication");
    await picture("2-map-last-publication");
    await part("cutoff").filter({ hasText: "16:00 IST" }).waitFor({ timeout: 40_000 });
    assert.equal(await page.locator("[data-delay]").isVisible(), false);
    await part("count").waitFor();
    assert.ok(await page.evaluate(() => window.gone) < 5, "The numbers stay while the newer ones load");
    host.set({ wait: 18_000, only: "latest.json" });
    await go(place);
    await part("count").waitFor({ timeout: 16_000 });
    await picture("3-place-last-publication");
    assert.match(await part("cutoff").innerText(), /15:30 IST\. Still looking for newer data\. This is 1 hour old\.$/);
    const newer = page.getByRole("button", { name: "Show newer data" });
    await newer.waitFor({ timeout: 40_000 });
    await picture("4-place-newer-data");
    host.set({});
    await newer.click();
    await part("cutoff").filter({ hasText: /16:00 IST$/ }).waitFor();
    // An old copy is never used, however slow the host is.
    await page.clock.setFixedTime(new Date(+fixtureTime + 4 * 3_600_000));
    host.set({ wait: 6_000, only: "latest.json" });
    await go("");
    await page.waitForTimeout(4_800);
    assert.equal(await page.locator("[data-count]").isVisible(), false);
    assert.ok(await page.getByText(slow).isVisible());
    await done();
  }

  /** Every page says that it is slow, gives up with a button, and comes back. */
  async function pages() {
    const list = [["", "Couldn’t load the hotspots.", "Try again", "5-map"], [place, "Couldn’t load the hotspots for this place.", "Retry", "6-state"],
      [district, "Couldn’t load the hotspots for this place.", "Retry", "7-district"], ["large-fires/", "Couldn’t load the fires.", "Try again", "8-large-fires"],
      ["fires/?id=" + dossierIds.large, "Couldn’t load this fire.", "Retry", "9-fire"], ["places/", "Couldn’t load hotspots by state.", "Retry", "10-states"]];
    const open = [];
    host.set({ wait: Infinity });
    for (const [path] of list) {
      const one = await start();
      await one.go(path);
      open.push(one);
    }
    for (const [i, { page, still, picture }] of open.entries()) {
      await page.getByText(slow).filter({ visible: true }).first().waitFor({ timeout: 15_000 });
      await still(`${list[i][3]} while slow`);
      await picture(`${list[i][3]}-slow`);
    }
    host.set({ fail: true });
    for (const [i, { page, picture }] of open.entries()) {
      await page.getByText(list[i][1]).filter({ visible: true }).first().waitFor({ timeout: 50_000 });
      await picture(`${list[i][3]}-given-up`);
    }
    host.set({});
    for (const [i, { page, part, done }] of open.entries()) {
      assert.equal(await page.getByText("still work.").filter({ visible: true }).count(), 0, "One message is enough");
      await page.getByRole("button", { name: list[i][2], exact: true }).filter({ visible: true }).press("Enter");
      await (list[i][3] === "9-fire" ? part("headline") : list[i][3] === "8-large-fires" ? part("large-count") : part("count")).waitFor().catch(async error => {
        throw new Error(`${list[i][3]} did not come back: ${(await page.locator("main").innerText()).slice(0, 300)}`, { cause: error });
      });
      await done();
    }
  }

  try {
    const only = process.env.SLOW_ONLY;
    const checks = { firstVisit, largeDirectory, ...(size === "desktop" ? { addresses } : {}), pages, lastPublication };
    for (const [name, check] of Object.entries(checks)) {
      if (only && only !== name) continue;
      await rm(root, { recursive: true, force: true });
      await cp(published, root, { recursive: true });
      await check();
      console.log(`slow data: ${name} at ${viewport.width} px`);
    }
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}
