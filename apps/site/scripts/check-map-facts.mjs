import assert from "node:assert/strict";
import { cellToLatLng, latLngToCell } from "h3-js";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime, otherLandAt, otherLandOlderAt } from "./fire-map-fixture.mjs";

const hour = 3_600_000;
const trouble = "Part of the map could not load. The numbers and lists still work.";

export async function checkOtherLand(browser, url, sizes) {
  for (const hasTouch of [false, true]) {
    const page = await browser.newPage({ hasTouch, isMobile: hasTouch, viewport: hasTouch ? sizes.phone : sizes.desktop,
      colorScheme: hasTouch ? "dark" : "light", reducedMotion: "reduce" });
    try {
      await page.clock.setFixedTime(fixtureTime);
      const map = page.locator("[data-canvas] canvas"), card = page.locator("[data-hover]"), legend = page.locator("[data-legend]");
      const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
      const middle = (level, at) => cellToLatLng(latLngToCell(...at, level));
      const show = async (zoom, level, width, at = otherLandAt, period = "24h") => {
        const [lat, lon] = middle(level, at);
        const loaded = page.waitForResponse(response => response.url().endsWith(`h3-r${level}.json`));
        await page.goto(`${url}?land=other&window=${period}&view=${lon},${lat},${zoom}`);
        await loaded;
        await legend.getByText(`Areas about ${width} km wide, not exact places`).waitFor();
        await page.waitForLoadState("networkidle");
      };
      const cardSays = async (level, at = otherLandAt, count = 9) => {
        const [lat, lon] = middle(level, at);
        await card.getByText(`${count} hotspots on other land`, { exact: true }).waitFor();
        await card.getByText(`Middle of this area: ${lat.toFixed(3)}° N, ${lon.toFixed(3)}° E`, { exact: true }).waitFor();
      };
      if (hasTouch) {
        await show(2.5, 7, 2.5);
        await map.tap();
        await page.waitForURL(target => target.searchParams.get("alert") === "100000002");
        await show(2.5, 7, 2.5, otherLandOlderAt, "7d");
        await map.tap();
        await page.getByRole("heading", { name: "Quiet and Still Territory", exact: true, level: 2 }).waitFor();
      } else {
        await show(4, 7, 2.5, otherLandOlderAt, "7d");
        await map.hover();
        await cardSays(7, otherLandOlderAt, 10);
        await map.click();
        await page.getByRole("heading", { name: "Quiet and Still Territory", exact: true, level: 2 }).waitFor();
      }
      await page.emulateMedia({ colorScheme: hasTouch ? "light" : "dark" });
      await show(9.2, 8, 1);
      if (hasTouch) {
        await map.tap();
        await cardSays(8);
        await zoomIn.tap();
        await card.waitFor({ state: "hidden" });
        await map.tap();
        await cardSays(8);
        await map.tap({ position: { x: 40, y: 115 } });
        await card.waitFor({ state: "hidden" });
      } else {
        await map.hover();
        await cardSays(8);
        await map.click();
        await cardSays(8);
        await page.route("**/published/latest.json", async route => {
          const response = await route.fetch(), json = await response.json();
          json.version += "-coarse";
          delete json.h3[7];
          delete json.h3[8];
          await route.fulfill({ response, json });
        });
        await show(6, 5, 17);
        await show(7, 6, 6.5);
      }
    } finally { await page.close(); }
  }
}

/** Open the map with a few helpers. A test changes a published file with `change`, or takes it away with `fail`. */
export const starter = ({ open, url, mapReady }) => async (path, options) => {
  const { page, errors, close } = await open(path, options, mapReady);
  const part = name => page.locator(`[data-${name}]`);
  return {
    page, close, part, rows: part("rows").locator("li"), count: part("count"),
    button: name => page.getByRole("button", { name, exact: true }),
    heading: name => page.getByRole("heading", { name, level: 2, exact: true }).waitFor(),
    /** A new document. A change of the hash alone keeps the old one and its publication. */
    go: async path => {
      await page.goto("about:blank");
      await page.goto(url + path);
      await page.locator(mapReady).waitFor();
    },
    address: () => { const { search, hash } = new URL(page.url()); return decodeURIComponent(search) + hash; },
    change: (file, edit) => page.route("**/" + file, async route => {
      const json = await (await route.fetch()).json();
      edit(json);
      await route.fulfill({ json });
    }),
    fail: file => page.route("**/" + file, route => route.fulfill({ status: 503 })),
    /** Only the refusals that a test asks for may be in the console. */
    done: async () => {
      assert.deepEqual(errors.filter(message => !/Failed to load resource.*(503|404|ERR_FAILED)/.test(message)), []);
      await close();
    },
  };
};

/** The list, the map, the address and the pages of a place must say the same thing. */
export async function checkMapFacts({ open, url, mapReady, sizes, only }) {
  const start = starter({ open, url, mapReady });

  /** A district with the code of a state. */
  async function sharedCode() {
    const { page, part, rows, button, heading, address, change, go, done } = await start("#place=9002-98");
    await heading("Still District");
    assert.match(await part("page").getAttribute("href"), /synthetic-territory-9002%2Fstill-district-98|still-district-98/);
    await page.reload();
    await page.locator(mapReady).waitFor();
    await heading("Still District");
    assert.equal(address(), "#place=9002-98", "A reload keeps the district");
    await button("Save place: Still District").press("Enter");
    await button("Saved: Still District. Remove from My places").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("fimra-my-places")), '["9002-98"]');
    await go("#place=98");
    await heading("Quiet and Still Territory");
    await button("Save place: Quiet and Still Territory").waitFor();
    await part("back").press("Enter");
    await heading("India");
    await page.getByRole("tab", { name: "My places" }).press("Enter");
    await rows.getByRole("button", { name: /^Still District/ }).press("Enter");
    await heading("Still District");
    assert.equal(address(), "#place=9002-98");

    // The TV view gets the kept places through the address.
    await part("back").press("Enter");
    await heading("Synthetic Territory 9002");
    await part("back").press("Enter");
    await button("TV view").press("Enter");
    await page.getByRole("combobox", { name: "Places to show" }).selectOption({ label: "Move between My places" });
    assert.equal(new URL(page.url()).searchParams.get("tour"), "9002-98");
    await button("Exit TV view").press("Enter");

    await change("areas/india/summary.json", data => {
      data.top_districts.last_24h.unshift([{ name: "Still District", lgd_code: "98", slug: "still-district-98", state_lgd_code: "9002",
        state_name: "Synthetic Territory 9002", url: "/places/synthetic-territory-9002/still-district-98" }, 30]);
    });
    await page.evaluate(() => localStorage.removeItem("fimra-map"));
    await go("");
    await rows.getByRole("button", { name: /^Still District/ }).press("Enter");
    await heading("Still District");

    // The page of the district opens the same map, and My places names the district.
    await part("page").press("Enter");
    await page.getByRole("heading", { name: "Still District", exact: true, level: 1 }).waitFor();
    await page.locator("[data-map][href$='#place=9002-98']").press("Enter");
    await page.waitForURL(target => target.hash === "#place=9002-98" && !target.search);
    await heading("Still District");
    await page.goto(url + "places/");
    const mine = page.locator("[data-mine]").getByRole("link");
    await mine.waitFor();
    assert.match(await mine.innerText(), /^Still District\s+Synthetic Territory 9002/);

    // Links and saves from before have the code of the district alone.
    await page.evaluate(() => { localStorage.setItem("fimra-my-places", '["9999"]'); });
    await go("#place=9999");
    await heading("Demo District");
    await button("Saved: Demo District. Remove from My places").press("Enter");
    await button("Save place: Demo District").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("fimra-my-places")), "[]");
    await done();
  }

  /** Heat, satellite and "seen more than once" follow the chosen time. */
  async function filters() {
    const { page, part, rows, count, button, change, fail, address, go, done } = await start("");
    // In the week this fire had 60 MW, two satellites and three passes. In the last day it had 12 MW in one pass.
    await change("fire-groups.json", data => {
      Object.assign(data.groups[1], { passes: 3, satellites: ["NOAA-20", "NOAA-21"], frp_mw_max: 60 });
    });
    await change("hotspots-24h.geojson", data => {
      for (const { properties } of data.features) if (properties.hotspot_id === "2") Object.assign(properties, { satellite: "N20", frp_mw: 12.04 });
    });
    const shows = async (query, ids) => {
      await go(query + "&hide=steady#place=9999");
      await count.waitFor();
      assert.equal(await count.innerText(), String(ids), query);
      assert.equal(await rows.count(), ids, `List of ${query}`);
      await button("Filters · 1").press("Enter");
      await page.getByText(new RegExp(` marks shown, ${ids} possible fires?\\.`)).waitFor();
    };
    await shows("?satellite=NOAA-21", 0);
    await shows("?window=7d&satellite=NOAA-21", 1);
    await shows("?again=1", 0);
    await shows("?window=7d&again=1", 2);
    await shows("?heat=50", 0);
    await shows("?window=7d&heat=50", 1);
    await go("?satellite=NOAA-20#place=9999");
    await count.waitFor();
    assert.equal(await count.innerText(), "1", "Short satellite codes have a full name");
    await button("7 days").press("Enter");
    await page.waitForFunction(() => document.querySelector("[data-count]").textContent === "2");

    await go("?satellite=NOAA-21&tv=1");
    await count.waitFor();
    assert.equal(await count.innerText(), "0", "The TV view counts the same fires");

    // Without the points the answer is not known, so the page says so and shows everything.
    await fail("hotspots-24h.geojson");
    await go("?satellite=NOAA-21#place=9999");
    await page.getByText("Filters are unavailable. Showing all hotspots.").waitFor();
    assert.equal(await count.innerText(), "19");
    await part("trouble").getByText(trouble).waitFor();
    await page.unroute("**/hotspots-24h.geojson");
    await part("trouble-retry").press("Enter");
    await page.waitForFunction(() => document.querySelector("[data-count]").textContent !== "19");
    assert.equal(address(), "?satellite=NOAA-21#place=999-9999");
    assert.equal(await part("trouble").isVisible(), false);
    await done();
  }

  /** The address names what the map shows after every move. */
  async function addresses() {
    const { page, part, heading, address, go, done } = await start("");
    const settled = () => page.waitForTimeout(700);
    await page.locator("[data-rows]").getByRole("button", { name: /^Demo District/ }).press("Enter");
    await heading("Demo District");
    await settled();
    await page.goBack();
    await heading("India");
    await settled();
    assert.equal(address(), "", "Back to India leaves no view of the district");
    await page.goForward();
    await heading("Demo District");
    await settled();
    await part("back").press("Enter");
    await heading("Demo State");
    await part("back").press("Enter");
    await heading("India");
    assert.equal(address(), "");
    await settled();
    assert.equal(address(), "", "India has no view");

    // A view that the reader chose comes back.
    await go("?view=78.4000,22.4500,8.50");
    await page.locator("[data-rows]").getByRole("button", { name: /^Demo District/ }).press("Enter");
    await heading("Demo District");
    await settled();
    await page.goBack();
    await heading("India");
    await settled();
    assert.equal(address(), "?view=78.4000,22.4500,8.50");
    await done();
  }

  /** Each part of the map that fails says so, and "Try again" brings it back. */
  async function failures() {
    const { page, part, rows, heading, fail, go, done } = await start("");
    const again = part("trouble-retry");
    const returns = async (file, path, prove) => {
      await fail(file);
      await go(path);
      await part("trouble").getByText(trouble).waitFor();
      await page.unroute("**/" + file);
      await again.press("Enter");
      await part("trouble").waitFor({ state: "hidden" });
      // The message must stay away once the file had time to load.
      await page.waitForTimeout(700);
      assert.equal(await part("trouble").isVisible(), false, `${file} loads again`);
      await prove?.();
    };
    const asked = [];
    page.on("request", request => asked.push(request.url()));
    const loads = file => async () => assert.ok(asked.filter(address => address.endsWith(file)).length > 1, `${file} is asked for again`);
    await returns("fire-groups.json", "?window=7d#place=9999", async () => { await heading("Demo District"); await rows.nth(3).waitFor(); assert.equal(await rows.count(), 4); });
    await returns("official-alerts.json", "", loads("official-alerts.json"));
    await returns("labels.json", "", loads("labels.json"));
    await returns("official-alert-areas.json", "", loads("official-alert-areas.json"));
    assert.ok(!asked.some(address => /h3-r\d\.json$/.test(address)), "The areas load only for other land");
    await returns("h3-r7.json", "?land=other", loads("h3-r7.json"));
    await returns("hotspots-24h.geojson", "?view=78.38,22.46,11", loads("hotspots-24h.geojson"));

    // The drawn map comes in parts, when the reader moves.
    await go("");
    await page.waitForLoadState("networkidle");
    await page.route("**/*.pmtiles", route => route.abort());
    await page.getByRole("button", { name: "Zoom in", exact: true }).press("Enter");
    await part("trouble").getByText(trouble).waitFor();
    await page.unroute("**/*.pmtiles");
    const drawn = page.waitForResponse(response => response.url().endsWith(".pmtiles"));
    await again.press("Enter");
    await drawn;
    await page.waitForLoadState("networkidle");
    assert.equal(await part("trouble").isVisible(), false, "The drawn map loads again");

    // The list of states has its own message, next to the list.
    await fail("areas/states.json");
    await go("");
    await page.getByRole("tab", { name: "States" }).press("Enter");
    await part("none").getByText("Couldn’t load these places.").waitFor();
    await page.unroute("**/areas/states.json");
    await part("place-view").getByRole("button", { name: "Try again" }).press("Enter");
    await rows.getByRole("button", { name: /^Demo State/ }).waitFor();

    // The optional fire data can be asked for again.
    await fail("fire-groups.json");
    await fail("*-directory.json");
    await page.goto(url + "places/?place=demo-state-999");
    await page.getByText("Couldn’t load the fires seen more than once.").waitFor();
    assert.equal(await part("count").innerText(), "25", "Hotspot counts still load without the fire files");
    assert.equal(await page.locator("[data-map-picture], canvas").count(), 0);
    await page.unroute("**/fire-groups.json");
    // A count that did not load is not zero.
    await page.locator("[data-districts] tbody tr").first().getByRole("cell", { name: /Not available/ }).waitFor();
    await page.unroute("**/*-directory.json");
    await part("large-retry").press("Enter");
    await part("large").getByText("0", { exact: true }).waitFor();
    await page.locator("[data-fires]").getByRole("button", { name: "Retry" }).press("Enter");
    await page.locator("[data-fires] li").first().waitFor();
    await done();
  }

  /** The nearest fire follows the chosen time, and falls back on the week. */
  async function near() {
    const { page, part, change, button, go, done } = await start("?window=7d", { viewport: sizes.phone,
      geolocation: { longitude: 78.41, latitude: 22.46 } });
    // The only fire close by is six days old.
    await change("fire-groups.json", data => {
      const old = data.groups[1];
      delete old.day;
      Object.assign(old, { lon: 78.415, lat: 22.465, last: new Date(+fixtureTime - 6 * 24 * hour).toISOString() });
    });
    await page.reload();
    await page.locator(mapReady).waitFor();
    await button("Near me").press("Enter");
    const message = page.getByText("Your browser did not share your location.");
    await message.waitFor();
    const box = await message.boundingBox();
    for (const tool of await page.locator("[data-tools] button:visible, [data-near-button]").all()) {
      const other = await tool.boundingBox();
      assert.ok(box.x + box.width <= other.x || other.x + other.width <= box.x || box.y + box.height <= other.y || other.y + other.height <= box.y,
        `The message is clear of ${await tool.innerText()}`);
    }
    await page.context().grantPermissions(["geolocation"]);
    await button("Near me").press("Enter");
    const words = () => part("near").innerText();
    await part("near").waitFor();
    assert.match(await words(), /Nearest possible fire in forest or tree cover\s*\d+ km [a-z-]+, seen 6 days ago|Nearest possible fire in forest or tree cover\s*[^,]*, seen 6 days ago/);
    await button("24 hours").press("Enter");
    assert.doesNotMatch(await words(), /days ago/, "24 hours names a fire of the last 24 hours");
    assert.match(await words(), /Nearest possible fire in forest or tree cover/);
    await button("Season").press("Enter");
    assert.match(await words(), /Nearest this week, in forest or tree cover[^]*6 days ago/);
    // Nothing in the last 24 hours at all.
    await change("fire-groups.json", data => { for (const group of data.groups) delete group.day; });
    await go("?window=24h");
    await button("Near me").press("Enter");
    await part("near").getByText(/^None in the last 24 hours\. Nearest this week, in forest or tree cover/).waitFor();
    await done();
  }

  /** The pages of a place list every fire seen more than once in the chosen time. */
  async function seenAgain() {
    const { page, change, fail, done } = await start("");
    // The short list stops at 24 KB, so it has one fire here. The marks on the map have twelve more.
    await change("*listing.json", data => {
      data.truncated = true;
      data.items = data.items.filter(({ tier }) => tier === "tracked");
    });
    const crowded = () => change("fire-groups.json", data => {
      const [first] = data.groups;
      data.groups.push(...[..."BCDEFGHIJKLM"].map((letter, i) => ({ ...first, id: `90${i}`, members: [`90${i}`], event: "IN-2026-" + letter.repeat(26),
        last: new Date(+fixtureTime - (i < 3 ? 3 : 50) * hour).toISOString(), large: false, day: i < 3 ? { hotspots: 1 } : undefined,
        ...(i === 11 && { district: "Still District", district_lgd_code: "98", state: "Synthetic Territory 9002", state_lgd_code: "9002" }) })));
    });
    await crowded();
    const section = page.locator("[data-fires]"), rows = section.locator("li");
    await page.goto(url + "places/?place=demo-state-999");
    await section.getByText(/^4 possible fires in forest or tree cover, last seen in the last 24 hours\./).waitFor();
    assert.equal(await rows.count(), 4);
    await page.getByRole("button", { name: "7 days", exact: true }).press("Enter");
    await section.getByText(/^12 possible fires in forest or tree cover, last seen in the last 7 days\./).waitFor();
    assert.equal(await rows.count(), 10, "A long list shows the first ones");
    await section.getByRole("button", { name: "Show more" }).press("Enter");
    assert.equal(await rows.count(), 12);
    assert.equal(await rows.nth(10).getByRole("link").evaluate(row => row === document.activeElement), true);
    await section.getByText(/^The Fires page can show another number, because it counts in another way\./).waitFor();
    assert.match(await section.getByRole("link", { name: "See all on Fires" }).getAttribute("href"), /fires\/\?state=999#7d$/);
    await page.getByRole("button", { name: "Season", exact: true }).press("Enter");
    await section.getByText(/^12 possible fires .* This list does not reach back to the start of the season\.$/).waitFor();

    // A district lists each possible fire of the week. The position tells two with the same time apart.
    await page.goto(url + "places/?place=demo-state-999/demo-district-9999#7d");
    const here = page.locator("[data-fires-here]"), links = here.locator("tbody a");
    await here.getByRole("button", { name: /^See all \d+ possible fires$/ }).waitFor();
    assert.equal(await links.count(), 6, "The first rows fit beside the map");
    await here.getByRole("button", { name: /^See all/ }).press("Enter");
    const names = await links.evaluateAll(items => items.map(item => item.getAttribute("aria-label")));
    assert.ok(names.length > 6 && names.every(name => /^\d+ \w+, \d\d:\d\d( Large| Seen more than once)?, \d+\.\d{3}° N, \d+\.\d{3}° E$/.test(name)), names.join("; "));
    assert.equal(await links.nth(6).evaluate(row => row === document.activeElement), true, "The focus goes on to the new rows");
    assert.equal(await page.locator("[data-fires]").isVisible(), false);
    const above = await here.boundingBox(), weather = await page.locator("[data-forecast]").boundingBox();
    assert.ok(above.y < weather.y, "Fires come before the weather");
    const failed = page.locator("[data-fires-here]").getByRole("button", { name: "Retry" });
    await page.unroute("**/fire-groups.json");
    await fail("fire-groups.json");
    await page.reload();
    await failed.waitFor();
    await page.unroute("**/fire-groups.json");
    await failed.press("Enter");
    await links.first().waitFor();
    await crowded();

    // A district with the code of a state has its own fires. The state has none.
    await page.evaluate(() => localStorage.setItem("fimra-my-places", '["9002-98","98","999"]'));
    await page.goto(url + "places/#7d");
    const mine = name => page.locator("[data-mine]").getByRole("link", { name });
    await mine(/^Still District.*1 possible fire seen more than once/).waitFor();
    await mine(/^Demo State.*12 possible fires seen more than once/).waitFor();
    assert.doesNotMatch(await mine(/^Quiet and Still Territory/).innerText(), /seen more than once/);
    await done();
  }

  /** India's total and the rows of the states agree. The rest has its own row, and zero is not the same as unknown. */
  async function stateRows() {
    const { page, change, fail, done } = await start("");
    const rows = page.locator("[data-ranked] tbody tr");
    const words = async row => (await row.innerText()).replace(/\s+/g, " ").trim();
    await change("states.json", data => { data.rows.find(([place]) => place.lgd_code === "999")[1] -= 3; });
    await change("*-directory.json", data => {
      const fire = data.items.find(item => item.id === dossierIds.large);
      Object.assign(fire, { state_name: null, last_seen: "2026-11-19T07:23:00Z" });
    });
    await page.goto(url + "places/");
    await rows.first().getByRole("cell", { name: "0", exact: true }).waitFor();
    assert.equal(await words(rows.first()), "Demo State 22 0");
    const rest = Number((await page.locator("[data-count]").innerText()).replace(",", "")) - 22 - 2;
    assert.equal(await words(rows.last()), `State not known Counted for India only ${rest.toLocaleString("en-IN")} 1`);
    assert.equal(await rows.last().getByRole("link").count(), 0);
    await fail("*-directory.json");
    await page.reload();
    // The page asks a few more times first.
    await rows.first().filter({ hasText: "Not available" }).waitFor();
    assert.equal(await words(rows.first()), "Demo State 22 — Not available");
    await done();
  }

  // A name runs one of them alone.
  const checks = { sharedCode, addresses, near, filters, failures, seenAgain, stateRows };
  // One map at a time: they share one software renderer, and a press waits for it.
  for (const [name, check] of Object.entries(checks)) if (!only || only === name) await check();
}
