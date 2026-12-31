import assert from "node:assert/strict";
import { starter } from "./check-map-facts.mjs";

const state = "places/?place=demo-state-999", district = state + "/demo-district-9999";
const live = ["official-line", "delay", "feed-delay", "weather", "near", "week", "filters-button", "info", "satellite", "coverage"];

/** Frame the district before looking for the mark by the text under the pointer. */
async function findDistrictMark(page, text) {
  await page.getByRole("button", { name: "Show all of Demo District" }).press("Enter");
  await page.waitForLoadState("networkidle");
  const found = await page.waitForFunction(source => {
    scrollTo(0, 0);
    const canvas = document.querySelector("[data-canvas] canvas"), card = document.querySelector("[data-hover]");
    const box = canvas.getBoundingClientRect();
    for (let y = box.top + 4; y < box.bottom; y += 8) for (let x = box.left + 4; x < box.right; x += 8) {
      canvas.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true }));
      if (!card.hidden && new RegExp(source).test(card.innerText)) return { x, y };
    }
    return null;
  }, text.source, { polling: 500, timeout: 20_000 });
  return found.jsonValue();
}

/** A past month on the map and on the pages of the places. */
export async function checkMonths({ open, url, axe, mapReady, sizes, only }) {
  const start = starter({ open, url, mapReady });
  const words = async locator => (await locator.innerText()).replace(/\s+/g, " ").trim();
  /** Links change the hash only, so this keeps the page. */
  const visit = async (page, path) => { await page.goto("about:blank"); await page.goto(url + path); };

  async function onTheMap() {
    const { page, part, address, button, done } = await start("");
    const asked = [];
    page.on("request", request => asked.push(request.url().split("/").at(-1).replace(/^[0-9a-f]{64}-/, "")));
    const month = page.getByRole("combobox", { name: "Month" }), number = part("month-count"), archive = part("archive");
    assert.equal(await archive.isVisible(), false, "24 hours stays the start");
    assert.equal(await part("times").getByRole("button", { name: "24 hours" }).getAttribute("aria-pressed"), "true");
    assert.deepEqual(await month.locator("option").allInnerTexts(), ["Month", "April 2026 so far", "March 2026", "November 2025", "February 2024"]);
    assert.ok(!asked.some(name => /month\.json|dots\.png|points\.json$/.test(name)), "The start reads no month");

    asked.length = 0;
    await month.selectOption("2026-03");
    await number.waitFor();
    assert.equal(await number.innerText(), "40");
    assert.match(await words(archive), /^Archive March 2026 Back to today$/);
    assert.equal(await part("times").getByRole("button", { pressed: true }).count(), 0);
    assert.equal(address(), "?window=2026-03");
    for (const name of live) if (await part(name).count()) assert.equal(await part(name).first().isVisible(), false, `${name} is about now`);
    const text = await page.locator(".panel").innerText();
    assert.doesNotMatch(text, /\bago\b|forecast|alert/i, "An archive shows nothing live");
    assert.match(text, /This does not|Possible fires, not confirmed\./);
    assert.match(text, /1 Mar 2026 to 31 Mar 2026, in Indian time/);
    assert.match(text, /Hotspots on other land: 12\. We count these as a total only/);
    assert.match(await words(part("legend")), /Heat in March 2026.*Dots can overlap/);
    assert.deepEqual(await part("month-rows").locator("li").evaluateAll(rows => rows.map(row => row.innerText.replace(/\s+/g, " ").trim())),
      ["Demo District Demo State 30 hotspots", "Second District Demo State 8 hotspots"]);
    await page.waitForLoadState("networkidle");
    assert.ok(asked.includes("dots.png"));
    assert.ok(!asked.some(name => /^state\.json|points\.json|boxes\.json|points\.csv/.test(name)), "India needs the picture and one small file");
    await axe(page, "a past month on the map");

    // The place and the month stay together in the address, in Back and after a reload.
    await part("month-rows").getByRole("button", { name: /Demo District/ }).press("Enter");
    await part("name").getByText("Demo District").waitFor();
    await part("month-fires").waitFor();
    assert.equal(address(), "?window=2026-03#place=999-9999");
    assert.equal(await number.innerText(), "30");
    assert.equal(await part("page").getAttribute("href").then(href => href.split("#")[1]), "2026-03");
    const rows = part("month-fire-rows").locator("li"), range = part("month-fires").locator("[data-range]");
    assert.equal(await rows.count(), 6, "Six fires at a time");
    assert.equal(await range.innerText(), "1–6 of 9");
    const first = await rows.getByRole("link").evaluateAll(links => links.map(link => link.href));
    await part("month-fires").getByRole("button", { name: "Next" }).press("Enter");
    assert.equal(await range.innerText(), "7–9 of 9");
    await page.waitForFunction(() => document.querySelectorAll("[data-month-fire-rows] li").length === 3);
    const all = [...first, ...await rows.getByRole("link").evaluateAll(links => links.map(link => link.href))];
    assert.equal(new Set(all).size, 9, "Every fire once");
    await page.reload();
    await number.waitFor();
    assert.equal(await words(part("name")), "Demo District");
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("[data-month-count]").textContent === "40");
    await page.goBack();
    await part("count").waitFor();
    assert.equal(await archive.isVisible(), false, "Back leaves the archive");
    await page.goForward();
    await archive.waitFor();
    await button("Back to today").press("Enter");
    await part("count").waitFor();
    assert.equal(address(), "");
    assert.equal(await part("times").getByRole("button", { name: "24 hours" }).evaluate(node => node === document.activeElement), true);
    assert.equal(await part("official-line").isVisible(), true);
    assert.equal(await page.locator("header nav a").first().getAttribute("href").then(href => href.includes("window")), false);
    await done();
  }

  /** One press lists every fire behind marks that lie on top of each other. */
  async function press() {
    for (const viewport of [sizes.desktop, sizes.phone]) {
      const { page, part, done } = await start("", { viewport });
      await visit(page, "?window=2026-03#place=999-9999");
      await page.locator(mapReady).waitFor();
      await part("month-fires").waitFor();
      const spot = part("spot-view");
      const at = await findDistrictMark(page, /^Large possible fire\s*(8|9|1[0-5]) hotspots/);
      await page.mouse.click(at.x, at.y);
      await part("spot-fires").getByRole("heading", { name: "8 large possible fires here" }).waitFor();
      const list = part("spot-fires");
      assert.equal(await list.locator("li").count(), 6);
      await list.getByRole("button", { name: "Next" }).click();
      assert.equal(await list.locator("[data-range]").innerText(), "7–8 of 8");
      assert.match(await list.getByRole("link").first().getAttribute("href"), /\?fire=IN-2026-/);
      assert.match(await spot.innerText(), /March 2026 · within/);
      await axe(page, "what one press can mean", "[data-spot-view]");
      await part("spot-back").click();
      assert.equal(await part("month-count").innerText(), "30");
      await done();
    }
  }

  /** Months without heat, months that still run, and months without files. */
  async function edges() {
    const { page, part, done } = await start("");
    await visit(page, "?window=2024-02");
    await part("month-count").waitFor();
    assert.equal(await part("month-count").innerText(), "0");
    assert.match(await part("month-view").innerText(), /This does not rule out fire\./);
    assert.match(await part("month-view").innerText(), /1 Feb 2024 to 29 Feb 2024/);
    await visit(page, "?window=2025-11");
    await part("month-count").waitFor();
    assert.equal(await part("month-count").innerText(), "1");
    assert.match(await words(part("month-peak")), /^Most 1 on 1 Nov/);
    await visit(page, "?window=2026-04");
    await part("month-count").waitFor();
    assert.match(await words(part("archive")), /April 2026 so far/);
    assert.match(await part("month-view").innerText(), /Data to 14 Apr 2026, 15:30 IST/);
    await visit(page, "?window=2026-03#place=98");
    await part("month-count").waitFor();
    assert.equal(await part("month-count").innerText(), "0", "A state without heat");
    await visit(page, "?window=2023-01");
    await part("count").waitFor();
    assert.equal(await part("no-month").innerText(), "We have no numbers for January 2023.");
    assert.equal(await part("archive").isVisible(), false);

    // Without the picture the numbers and lists still work, and the map can ask again.
    await page.route("**/*-dots.png", route => route.fulfill({ status: 503 }));
    await visit(page, "?window=2026-03");
    await part("month-count").waitFor();
    await part("trouble").getByText("Part of the map could not load. The numbers and lists still work.").waitFor();
    assert.equal(await part("month-rows").locator("li").count(), 2);
    await page.unroute("**/*-dots.png");
    const came = page.waitForResponse(response => response.url().endsWith("-dots.png") && response.ok());
    await part("trouble-retry").press("Enter");
    await came;
    assert.equal(await part("trouble").isVisible(), false);

    // A month that did not load says so and leaves the choice of time.
    await page.route("**/*-month.json", route => route.fulfill({ status: 503 }));
    await visit(page, "?window=2026-03");
    await part("month-view").getByText("Couldn’t load this month.").waitFor();
    await page.unroute("**/*-month.json");
    await part("month-retry").press("Enter");
    await part("month-count").waitFor();

    // An older publication has no months, and every old link still works.
    await page.route("**/published/latest.json", async route => {
      const json = await (await route.fetch()).json();
      delete json.months;
      await route.fulfill({ json });
    });
    await visit(page, "?window=2026-03");
    await part("count").waitFor();
    assert.equal(await part("month-pick").isVisible(), false);
    assert.equal(await part("no-month").innerText(), "Past months are not available now.");
    await visit(page, "?window=7d");
    await part("count").waitFor();
    assert.equal(await part("no-month").isVisible(), false);
    await done();
  }

  /** The pages of the places keep the month, and carry it to each other. */
  async function places() {
    for (const viewport of [sizes.desktop, sizes.phone]) {
      const { page, errors, close } = await open(state, { viewport });
      const part = name => page.locator(`[data-${name}]`);
      await page.getByRole("combobox", { name: "Month" }).selectOption("2026-03");
      const view = part("month-view");
      await part("month-count").waitFor();
      assert.equal(await part("month-count").innerText(), "38");
      assert.ok(page.url().endsWith("#2026-03"));
      assert.equal(await part("live").isVisible(), false);
      assert.match(await part("cutoff").innerText(), /1 Mar 2026 to 31 Mar 2026/);
      assert.match(await words(view), /Demo District 30 9 .*Second District 8 1/);
      assert.match(await words(view), /10 last seen in March 2026.*Past months list large fires only\./);
      assert.doesNotMatch(await view.innerText(), /\bago\b|forecast/i);
      await axe(page, `a past month of a state at ${viewport.width} px`);
      await view.getByRole("link", { name: "Demo District" }).first().click();
      await page.getByRole("heading", { name: "Demo District", level: 1 }).waitFor();
      await part("month-count").waitFor();
      assert.equal(await part("month-count").innerText(), "30", "A link keeps the month");
      assert.ok((await part("month-map").getAttribute("href")).endsWith("?window=2026-03#place=999-9999"));
      assert.equal(await part("month-large-count").innerText(), "9");
      assert.equal(await page.locator("[data-map-picture], canvas").count(), 0, "The archive also leaves the picture out");
      // The search keeps the month too.
      await page.keyboard.press("/");
      const search = page.getByRole("dialog", { name: "Search Open FIMRA" });
      await search.getByRole("combobox").fill("Demo State");
      await search.getByRole("option").first().click();
      await page.waitForURL(/demo-state-999\/?#2026-03$/);
      await part("month-count").waitFor();
      await page.getByRole("button", { name: "Back to today" }).click();
      await part("count").waitFor();
      assert.equal(await part("live").isVisible(), true);
      assert.ok(!page.url().includes("#"));
      await page.goBack();
      await part("month-count").waitFor();
      assert.deepEqual(errors, []);
      await close();
    }
    const { page, errors, close } = await open("places/#2026-03");
    const table = page.locator("main");
    await page.waitForFunction(() => /March 2026/.test(document.querySelector("[data-archive]").innerText) && /40/.test(document.querySelector("main").innerText));
    assert.match(await words(table), /Demo State 38 10/);
    assert.match(await page.locator("main").getByRole("link", { name: "Demo State" }).first().getAttribute("href"), /#2026-03$/);
    await axe(page, "the states in a past month");
    assert.deepEqual(errors, []);
    await close();
  }

  /** The two pages of fires have the same filters, and every fire of a month once. */
  async function fires() {
    const everyFire = async (page, list, name) => {
      const names = new Set(), next = list.getByRole("button", { name: "Next" }), range = list.locator("[data-range]");
      for (;;) {
        const before = await list.locator("tbody tr").first().elementHandle();
        for (const text of await name(list)) names.add(text);
        if (!await next.isVisible() || await next.getAttribute("aria-disabled") === "true") return names;
        await next.press("Enter");
        await page.waitForFunction(old => !old.isConnected, before);
        assert.match(await range.innerText(), / of 11$/);
      }
    };
    for (const viewport of [sizes.desktop, sizes.phone]) {
      const { page, errors, close } = await open("fires/", { viewport }, "[data-count]");
      const part = name => page.locator(`[data-${name}]`), pick = name => page.getByRole("combobox", { name });
      if (viewport === sizes.phone) await page.getByRole("button", { name: "Filters", exact: true }).press("Enter");
      await pick("Month").selectOption("2026-03");
      await part("unit").getByText("large possible fires last seen in March 2026", { exact: true }).waitFor();
      assert.equal(await part("count").innerText(), "11");
      assert.match(await words(part("archive")), /^Archive March 2026 Back to today$/);
      assert.match(await part("meaning").innerText(), /Past months list large fires only, not every fire\./);
      assert.equal(await part("by-place-title").innerText(), "By state");
      assert.equal(await words(part("place-rows")), "Demo State 10");
      assert.equal(await part("unplaced").innerText(), "1 more lies where our boundaries name no state.");
      assert.equal(await part("by-day-title").innerText(), "Last seen each day");
      const hrefs = await everyFire(page, part("fire-list"), list => list.locator("tbody a").evaluateAll(links => links.map(link => link.href)));
      assert.equal(hrefs.size, 11, "Every fire once");
      await axe(page, `the fires of a past month at ${viewport.width} px`);
      await part("place-rows").getByRole("button", { name: /Demo State/ }).press("Enter");
      await page.waitForFunction(() => document.querySelector("[data-count]").textContent === "10");
      assert.equal(await part("by-place-title").innerText(), "By district");
      await pick("District").selectOption({ label: "Second District" });
      await page.waitForFunction(() => document.querySelector("[data-count]").textContent === "1");
      assert.equal(new URL(page.url()).search + new URL(page.url()).hash, "?state=999&district=10000#2026-03");
      assert.equal(await part("map").getAttribute("href"), "/?large=1&window=2026-03#place=999-10000");
      await page.reload();
      await page.waitForFunction(() => document.querySelector("[data-count]").textContent === "1");
      if (viewport === sizes.phone) await page.getByRole("button", { name: "Filters", exact: true }).press("Enter");
      assert.equal(await pick("District").inputValue(), "10000", "A reload keeps the filters");
      await page.goBack();
      await page.waitForFunction(() => document.querySelector("[data-count]").textContent === "10");
      await pick("Month").selectOption("2024-02");
      await part("none").getByText("No possible fires in this time and place.").waitFor();
      await page.getByRole("button", { name: "Back to today" }).press("Enter");
      await part("meaning").getByText("At least two satellite passes saw each one.").waitFor();
      assert.equal(await part("archive").isVisible(), false);
      assert.deepEqual(errors, []);
      await close();
    }
    {
      // A past month does not load the list of every fire.
      const { page, close } = await open("404.html", {}, "h1");
      const asked = [];
      page.on("request", request => asked.push(request.url()));
      await page.goto(url + "fires/#2026-03");
      await page.locator("[data-fire-rows] tbody tr").first().waitFor();
      assert.ok(!asked.some(name => name.endsWith("-directory.json")));
      await close();
    }
    for (const viewport of [sizes.desktop, sizes.phone]) {
      const { page, errors, close } = await open("large-fires/?window=2026-03", { viewport }, mapReady);
      const part = name => page.locator(`[data-${name}]`);
      const unavailable = [];
      page.on("response", response => { if (response.status() === 404) unavailable.push(new URL(response.url()).pathname); });
      await part("large-unit").getByText("large possible fires last seen in March 2026", { exact: true }).waitFor();
      assert.equal(await part("large-count").innerText(), "11");
      assert.equal(await part("season-room").isVisible(), false);
      assert.match(await words(part("legend")), /^March 2026.*Dots can overlap$/);
      assert.doesNotMatch(await part("large-list").innerText(), /\bago\b/, "An archive shows nothing live");
      await axe(page, `large fires of a past month at ${viewport.width} px`);
      await part("order").getByRole("button", { name: "States" }).press("Enter");
      await part("place-rows").getByRole("button", { name: /Demo State/ }).press("Enter");
      await page.waitForFunction(() => document.querySelector("[data-large-count]").textContent === "10");
      assert.equal(new URL(page.url()).hash, "#place=999");
      await page.getByRole("button", { name: "Filters" }).press("Enter");
      await page.getByRole("combobox", { name: "District" }).selectOption({ label: "Demo District" });
      await page.waitForFunction(() => document.querySelector("[data-large-count]").textContent === "9");
      await page.getByRole("button", { name: "Done", exact: true }).filter({ visible: true }).press("Enter");
      // One press lists the fires whose dots lie on top of each other.
      const at = await findDistrictMark(page, /\D(8|9|1[0-5]) hotspots\. Seen over/);
      await page.mouse.click(at.x, at.y);
      await page.getByRole("heading", { name: "8 large possible fires here" }).waitFor();
      const here = part("here-view");
      await here.getByRole("button", { name: "Next" }).press("Enter");
      assert.equal(await here.locator("[data-range]").innerText(), "7–8 of 8");
      await page.waitForFunction(() => document.querySelectorAll("[data-here-rows] li").length === 2);
      await axe(page, "several large fires behind one press");
      await here.locator("li button").first().press("Enter");
      await page.getByRole("heading", { name: "Possible fire in Demo District", exact: true }).waitFor();
      assert.match(new URL(page.url()).search, /&fire=IN-2026-/);
      const past = page.locator("[data-fire-board] [data-past]");
      await past.waitFor();
      await page.reload();
      await past.waitFor();
      await page.getByRole("heading", { name: "Possible fire in Demo District", exact: true }).waitFor();
      await part("fire-back").press("Enter");
      await page.getByRole("button", { name: "Back to today" }).press("Enter");
      await part("large-unit").getByText("this season").waitFor();
      assert.equal(await part("season-room").isVisible(), true);
      assert.equal(unavailable.length, 4, "Opening and reloading an archived ID each check the old index before and after refreshing it");
      assert.ok(unavailable.every(path => /\/events\/id\/08\.json$/.test(path)), "Only the unpublished legacy ID shard is absent");
      assert.equal(errors.length, unavailable.length);
      assert.ok(errors.every(message => /Failed to load resource.*404/.test(message)));
      await close();
    }
  }

  /** The words, the lists and the pages of fires by the rule of the Forest Survey of India. */
  async function rule() {
    const { page, errors, close } = await open("404.html", {}, "h1");
    const part = name => page.locator(`[data-${name}]`), pick = name => page.getByRole("combobox", { name });
    let states, all;
    await page.route("**/published/latest.json", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), large_rule: "fsi-3-viirs-one-pass" } });
    });
    const biggest = `o/00/${"0".repeat(64)}-biggest.json`;
    await page.route("**/*-month.json", async route => {
      const month = await (await route.fetch()).json();
      if (month.month === "2026-03") states = month.state_files;
      await route.fulfill({ json: { ...month, biggest } });
    });
    await page.route(`**/${biggest}`, async route => {
      all ??= (await Promise.all(Object.values(states).map(async path => (await page.request.get(`${url}published/${path}`)).json()))).flatMap(file => file.fires);
      await route.fulfill({ json: { fires: all.toSorted((a, b) => b[5] - a[5]).slice(0, 3).map(row => [...row, 7]) } });
    });
    const newer = /one satellite pass saw 3 or more VIIRS hotspots close together\. This is the rule of the Forest Survey of India, used here on our own data\./;

    await page.goto(url + "large-fires/");
    await page.locator(mapReady).waitFor();
    await part("large-count").waitFor();
    assert.match(await words(part("large-list")), newer);
    assert.doesNotMatch(await words(part("large-list")), /eight VIIRS/);
    assert.equal(await part("season-room").isVisible(), false, "A past season is read by its months");
    await pick("Month").selectOption("2026-03");
    await part("large-unit").getByText("large possible fires last seen in March 2026", { exact: true }).waitFor();
    assert.equal(await part("large-count").innerText(), "11", "The number is every fire");
    assert.equal(await part("part-note").innerText(), "The 3 biggest of 11. Choose a state to see all of its fires.");
    assert.equal(await part("order").getByRole("button", { name: "Newest" }).isVisible(), false);
    assert.equal(await part("fire-rows").locator("li").count(), 3);
    await part("order").getByRole("button", { name: "States" }).press("Enter");
    assert.match(await words(part("by-place")), /By state Demo State 10 1 more lies where our boundaries name no state\./);
    await axe(page, "large fires by the rule of the Forest Survey of India");
    await part("place-rows").getByRole("button", { name: /Demo State/ }).press("Enter");
    await page.waitForFunction(() => document.querySelector("[data-large-count]").textContent === "10");
    assert.equal(await part("part-note").isVisible(), false);
    await part("order").getByRole("button", { name: "Biggest" }).press("Enter");
    assert.match(await words(part("fire-rows").locator("li").first()), /^Demo District Seen over 11 days, last 31 Mar 21$/);
    await part("order").getByRole("button", { name: "Newest" }).press("Enter");
    // The record is unavailable, so the panel shows the facts from its month.
    await page.route("**/events/id/*.json", route => route.fulfill({ json: { ids: {} } }));
    await part("fire-rows").locator("li button").nth(1).press("Enter");
    await page.locator("[data-fire-board] [data-past]").waitFor();
    const link = new URL(page.url());
    assert.match(link.searchParams.get("fire"), /^IN-2026-\w+$/);
    assert.equal(link.searchParams.get("window"), "2026-03");
    assert.equal(link.hash, "#place=999");
    assert.match(await words(page.locator("[data-fire-board] [data-panel-title]")), /^Possible fire in Demo District$/);
    assert.match(await words(part("place")), /^Large possible fire · Seen over \d+ days$/);
    assert.equal(await part("fire-numbers").getAttribute("href"), "/places/?place=999&large=1#2026-03");
    assert.match(await words(part("past-facts")), /^First seen 27 Feb 2026, 13:00 IST Last seen \d+ Mar 2026, 13:05 IST Hotspots \d+ Position 22\.4550, 78\.4000 Fire ID IN-2026-\w+$/);
    assert.equal(await part("past-map").getAttribute("href"), "/?window=2026-03#place=999-9999");
    assert.match(await words(page.locator("[data-fire-board] [data-past]")), newer);
    assert.equal(await page.locator("[data-fire-board] [data-observations]").isVisible(), false);
    await axe(page, "a fire of a past season without a page");
    await page.goto(url + `fires/?id=${link.searchParams.get("fire")}&month=2026-03&state=999`);
    await page.locator("[data-fire-board] [data-past]").waitFor();
    link.searchParams.set("window", "2025-11");
    await page.goto(link.href);
    await page.getByText("There is no page for this fire ID.").waitFor();

    await page.goto(url + "fires/#2026-03");
    await part("fire-rows").locator("tbody tr").first().waitFor();
    assert.equal(await part("count").innerText(), "11");
    assert.equal(await part("part-note").innerText(), "The 3 biggest of 11. Choose a state to see all of its fires.");
    await pick("State").selectOption({ label: "Demo State" });
    await page.waitForFunction(() => document.querySelector("[data-count]").textContent === "10");
    assert.equal(await part("part-note").innerText(), "");
    assert.equal(await part("order").getByRole("button", { name: "Most hotspots" }).getAttribute("aria-pressed"), "true");
    await page.getByRole("button", { name: "Back to today" }).press("Enter");
    await part("meaning").getByText("Each one is large or was seen in two satellite passes or more.").waitFor();
    for (const path of ["fires/", "methods/#fire-events"]) {
      await page.goto(url + path);
      await page.getByText(newer).first().waitFor();
      assert.equal(await page.getByText(/eight VIIRS hotspots/).filter({ visible: true }).count(), 0, path);
    }
    assert.deepEqual(errors, []);
    await close();
  }

  /** The season, the downloads and the wall screen. */
  async function others() {
    await Promise.all([sizes.desktop, sizes.phone].map(async viewport => {
      const { page, errors, close } = await open("season/", { viewport }, "[data-count]");
      const part = name => page.locator(`[data-${name}]`);
      await page.getByRole("combobox", { name: "Month" }).selectOption("2026-03");
      await part("month-view").locator("[data-month-count]").waitFor();
      assert.equal(await part("month-view").locator("[data-month-count]").innerText(), "40");
      assert.equal(await part("live").isVisible(), false);
      assert.match(await part("cutoff").innerText(), /1 Mar 2026 to 31 Mar 2026/);
      assert.match(await words(part("month-view")), /Top districts .*Demo District/);
      assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "March 2026");
      assert.equal(await part("month-large").getAttribute("href"), "/fires/?large=1#2026-03");
      assert.equal(await part("month-data").getAttribute("href"), "/data/?month=2026-03");
      await axe(page, `a past month of the season page at ${viewport.width} px`);
      await page.getByRole("button", { name: "Back to today" }).press("Enter");
      await part("count").waitFor();
      assert.equal(await part("live").isVisible(), true);
      await page.goto(url + "season/#numbers");
      await page.locator("#numbers").waitFor();
      assert.equal(await part("no-month").isVisible(), false, "Other links to a part of the page still work");
      assert.deepEqual(errors, []);
      await close();
    }));
    {
      const { page, errors, close } = await open("data/?month=2026-04", {}, "[data-indian-month]");
      const box = page.locator("[data-indian-month]");
      assert.equal(await page.locator("#archive-period").inputValue(), "monthly");
      assert.equal(await page.locator("#archive-month").inputValue(), "2026-04");
      assert.match(await words(box), /The same month in Indian time \d+ hotspots? in forest or tree cover in April 2026 so far, and \d+ on other land\. .*start and end a month at midnight in India\./);
      assert.match(await box.getByRole("link", { name: "Counts for each day and district (CSV)" }).getAttribute("href"), /-hotspot-counts-2026-04\.csv$/);
      assert.equal(await box.getByRole("link", { name: "See this month on the map" }).getAttribute("href"), "/?window=2026-04");
      assert.match(await page.locator("[data-archive-when]").innerText(), /in UTC\..*Its files end with 13 Apr 2026\./);
      await axe(page, "a month in the downloads");
      await page.locator("#archive-period").selectOption("daily");
      assert.equal(await box.isVisible(), false);
      assert.deepEqual(errors, []);
      await close();
    }
    await Promise.all([[1920, 1080], [1366, 768], [1280, 720]].map(async ([width, height]) => {
      const { page, close } = await open("?tv=1&window=2026-03", { viewport: { width, height } }, mapReady);
      const part = name => page.locator(`[data-${name}]`);
      await part("month-count").waitFor();
      const foot = await page.locator(".foot").boundingBox();
      for (const name of ["month-count", "month-span", "month-rows"]) {
        const { y, height: tall } = await part(name).boundingBox();
        assert.ok(y >= 0 && y + tall <= foot.y + 1, `TV ${width}: ${name}`);
      }
      assert.match(await page.locator(".panel").innerText(), /Archive · March 2026/);
      const key = await part("legend").boundingBox(), call = await page.locator(".foot a[href='tel:112']").boundingBox();
      for (const box of [key, call]) assert.ok(box.y > 0 && box.y + box.height <= height, `TV ${width}: the key and 112`);
      await close();
    }));
  }

  /** Large text on a small screen, and still while it loads. */
  async function fits() {
    for (const path of ["?window=2026-03", "?window=2026-03#place=999-9999", state + "#2026-03", district + "#2026-03", "places/#2026-03", "fires/#2026-03", "large-fires/?window=2026-03", "season/#2026-03", "data/?month=2026-03"]) {
      const { page, close } = await open(path, { viewport: { width: 320, height: 700 }, colorScheme: "dark" }, "h1");
      await page.waitForLoadState("networkidle");
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 320, `${path} reflows to ${width}px`);
      await axe(page, `${path} at 200% in dark`);
      await close();
    }
    await Promise.all([sizes.phone, sizes.desktop].map(async viewport => { for (const path of ["?window=2026-03", state + "#2026-03", "places/#2026-03", "fires/#2026-03", "large-fires/?window=2026-03", "season/#2026-03"]) {
      const { page, close } = await open("404.html", { viewport }, "h1");
      await page.addInitScript(() => {
        window.moved = 0;
        window.shiftList = [];
        new PerformanceObserver(list => { for (const shift of list.getEntries()) if (!shift.hadRecentInput) {
          window.moved += shift.value;
          window.shiftList.push([shift.value.toFixed(3), ...shift.sources.map(({ node, previousRect: a, currentRect: b }) => `${node?.className || node?.nodeName} ${a.top}+${a.height} to ${b.top}+${b.height}`)].join(", "));
        } })
          .observe({ type: "layout-shift", buffered: true });
      });
      let asked = 0;
      await page.route("**/published/**", async route => {
        await new Promise(resolve => setTimeout(resolve, 120 + 25 * Math.min(12, asked++)));
        await route.continue().catch(() => { /* The page closed. */ });
      });
      await page.goto(url + path);
      await page.waitForLoadState("networkidle");
      const moved = await page.evaluate(() => window.moved);
      assert.ok(moved < .05, `${path} moves ${moved.toFixed(3)} at ${viewport.width} px: ${await page.evaluate(() => window.shiftList.join("; "))}`);
      await close();
    } }));
  }

  const checks = { onTheMap, press, edges, places, fires, rule, others, fits };
  for (const [name, check] of Object.entries(checks)) if (!only || only === name) await check();
}
