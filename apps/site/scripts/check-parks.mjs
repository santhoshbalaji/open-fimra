import assert from "node:assert/strict";

export async function checkParks({ browser, url, sizes, axe }) {
  const context = await browser.newContext({ viewport: sizes.desktop, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [], requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(request.url()));
  const count = name => page.locator(`[data-park-${name}]:visible`).first().innerText();
  const row = name => page.getByRole("row", { name: new RegExp(name) });
  async function visit(path = "") {
    await page.waitForLoadState("networkidle");
    await page.goto(url + path);
    await page.waitForLoadState("networkidle");
  }
  try {
    await visit();
    await page.locator("[data-summary]:visible").waitFor();
    const { parks } = await (await page.request.get(url + "published/latest.json")).json();
    assert.ok(!requests.includes(url + "published/" + parks), "A cold map needs no park index");
    assert.ok(!requests.some(request => request.endsWith("-demo-park.json")), "A cold map needs no park record");
    await page.getByRole("button", { name: "Search place or fire ID" }).click();
    await page.getByRole("dialog").getByRole("combobox").fill("demo");
    const option = page.getByRole("option", { name: /Demo National Park/ });
    await option.waitFor();
    assert.deepEqual(await page.getByRole("listbox").getByRole("group").evaluateAll(groups =>
      groups.map(group => group.querySelector(".search-group-label").textContent)), ["States and territories", "Parks and tiger reserves", "Districts"]);
    assert.ok(await page.getByRole("option").count() <= 15);
    await option.click();
    await page.waitForURL("**/?park=demo-park");
    const panel = page.locator("[data-park-panel]");
    await panel.locator("[data-park-readout]:visible").waitFor();
    await page.locator(".map-park-name").waitFor();
    assert.equal(await count("inside"), "0");
    assert.equal(await count("around"), "0");
    await page.getByText("No hotspots seen in the last 24 hours.").waitFor();
    await panel.getByRole("button", { name: "See the last 7 days" }).click();
    await page.waitForURL("**/?park=demo-park&window=7d");
    await page.locator("[data-park-readout]:visible").waitFor();
    assert.equal(await count("inside"), "30");
    assert.equal(await count("around"), "2");
    await page.goBack();
    await page.waitForURL("**/?park=demo-park");
    await page.locator("[data-park-readout]:visible").waitFor();
    assert.equal(await count("inside"), "0");
    await page.getByRole("button", { name: /Save place: Demo National Park/ }).click();
    await page.locator("[data-month]:visible").selectOption("2024-25");
    await page.waitForURL("**/?park=demo-park&window=2024-25");
    await page.locator("[data-park-readout]:visible").waitFor();
    assert.equal(await count("inside"), "30");
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.locator("[data-park-readout]:visible").waitFor();
    assert.equal(await count("inside"), "30");
    assert.equal(await page.getByRole("link", { name: /Park areas/ }).getAttribute("href"), "https://www.openstreetmap.org/copyright");
    await page.waitForLoadState("networkidle");
    await page.getByRole("link", { name: "See the numbers" }).click();
    await page.waitForURL("**/parks/demo-park/#2024-25");
    await page.getByRole("heading", { name: "Demo National Park", exact: true }).waitFor();
    assert.equal(await count("inside"), "30");
    assert.equal(await page.locator("canvas").count(), 0);
    assert.match(await row("2023–24").innerText(), /part season from February 2024/);
    await page.getByRole("button", { name: "Up to 10 km around", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "Up to 10 km around", exact: true }).getAttribute("aria-pressed"), "true");
    await page.getByRole("link", { name: "Parks and tiger reserves", exact: true }).click();
    await page.waitForURL("**/parks/#2024-25");
    await page.waitForLoadState("networkidle");
    assert.deepEqual(await page.locator("[data-park-list-rows] tbody th").allTextContents().then(rows => rows.map(text => text.trim().split(/ · /)[0])),
      ["Demo National Park National park", "Quiet Tiger Reserve Tiger reserve"]);
    await page.getByLabel("Find a park or tiger reserve").fill("Example Grove");
    assert.equal(await page.locator("[data-park-list-rows] tbody tr").count(), 1);
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await page.getByLabel("Find a park or tiger reserve").inputValue(), "Example Grove");
    await page.getByLabel("State", { exact: true }).selectOption("999");
    await page.getByRole("button", { name: "My places", exact: true }).click();
    assert.match(await page.locator("[data-park-saved]").innerText(), /Demo National Park[\s\S]*30 inside · 1 up to 10 km around/);

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: sizes.phone.height });
      for (const path of ["parks/", "parks/demo-park/", "?park=demo-park&window=2026-03"]) {
        await visit(path);
        if (path.startsWith("?")) {
          await page.locator("[data-park-readout]:visible").waitFor();
          await page.waitForLoadState("networkidle");
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${path} overflows at ${width}px`);
      }
    }
    await visit("places/");
    await page.getByRole("link", { name: "Parks and tiger reserves" }).waitFor();
    await page.locator("[data-mine-rows]").getByRole("link", { name: /Demo National Park/ }).waitFor();
    await visit("places/demo-state-999/demo-district-9999/");
    await page.locator("[data-parks-here]").getByRole("link", { name: "Demo National Park" }).waitFor();
    await visit("?park=demo-park");
    await page.locator("[data-park-readout]:visible").waitFor();
    await page.getByRole("button", { name: "Demo State", exact: true }).click();
    await page.waitForURL("**/#place=999");
    await page.locator("[data-parks-here]").getByRole("link", { name: "Demo National Park" }).waitFor();
    await page.waitForLoadState("networkidle");

    await visit("parks/view/?park=demo-park#7d");
    await page.getByRole("heading", { name: "Demo National Park", exact: true }).waitFor();
    await page.locator("[data-park-content]:visible").waitFor();
    assert.equal(await count("inside"), "30");

    await visit("parks/demo-park/");
    if (browser.browserType().name() === "chromium") await axe(page, "Park numbers");
    await page.getByRole("button", { name: "Search place or fire ID" }).click();
    await page.getByRole("dialog").getByRole("combobox").fill("Example Grove");
    await page.getByRole("option", { name: /Demo National Park/ }).waitFor();
    await page.getByRole("dialog").getByRole("combobox").press("ArrowDown");
    await page.getByRole("dialog").getByRole("combobox").press("Enter");
    await page.waitForURL("**/parks/demo-park/");
    assert.deepEqual(errors, []);
  } catch (cause) {
    const shown = await page.locator("main").innerText({ timeout: 2_000 }).catch(() => "");
    throw new Error(`${browser.browserType().name()} could not check ${page.url()}
${errors.join("\n")}
${shown.slice(0, 500)}`, { cause });
  } finally {
    await context.close();
  }
}
