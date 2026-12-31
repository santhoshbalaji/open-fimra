import assert from "node:assert/strict";

export async function checkStateRates({ open, url, axe, viewport, dark }) {
  const { page, errors, requests, close } = await open("404.html", {
    viewport, colorScheme: dark ? "dark" : "light",
  }, "h1");
  const part = name => page.locator(`[data-${name}]`);
  const time = name => part("times").getByRole("button", { name, exact: true });
  const metric = name => part("metric").getByRole("button", { name, exact: true });
  const value = async (name, text) => part(name).getByText(text, { exact: true }).waitFor();
  const ready = () => page.locator('[data-panel="states"][data-loaded]').waitFor();
  const rows = part("ranked").locator("tbody tr");
  const archive = page.getByRole("combobox", { name: "Past", exact: true });
  let modern = false;
  try {
    await page.route(/\/published\/(?:areas\/)?latest\.json$/, async route => {
      const original = await (await route.fetch()).json();
      const additions = modern ? { parks: "demo-parks.json", seen_before: "demo-history.json" } : {};
      await route.fulfill({ json: { ...original, ...additions } });
    });
    await page.route(address => address.pathname === "/places/" && !address.searchParams.has("place"), async route => {
      const response = await route.fetch();
      const cover = '{"999":2000,"98":1200,"99":300}';
      const body = (await response.text()).replace(/data-tree-cover="[^"]*"/, `data-tree-cover='${cover}'`);
      await route.fulfill({ response, body });
    });
    await page.goto(url + "places/?by=rate#2026-03");
    await ready();
    assert.equal(await part("metric").isVisible(), false);
    assert.equal(await page.getByRole("combobox", { name: "Month", exact: true }).inputValue(), "2026-03");

    modern = true;
    requests.length = 0;
    await page.goto(url + "places/");
    await ready();
    assert.equal(await part("metric").isVisible(), false);
    assert.ok(!requests.some(request => /-month\.json$/.test(request.url())), "A short window needs no past month files");
    assert.deepEqual((await archive.locator("option").allTextContents()).slice(0, 3), ["Past", "2023–24, from Feb 2024", "April 2026 so far"]);

    await archive.selectOption("2026-03");
    const rate = metric("For each 1,000 sq km of tree cover");
    await rate.press("Enter");
    await value("rate-tile", "11");
    assert.equal(await part("count").innerText(), "38", "The rate uses hotspots with a known state");
    assert.match(page.url(), /\?by=rate#2026-03$/);
    assert.match(await rows.first().innerText(), /Demo State[\s\S]+2,000 sq km tree cover[\s\S]+19/);
    assert.equal(await rows.first().locator(".compact-prefix").isVisible(), viewport.width < 960);
    assert.equal(await rows.first().locator("td").last().isVisible(), viewport.width >= 960);
    await page.getByRole("button", { name: /See all \d+ states/ }).click();
    assert.match(await rows.last().innerText(), /State not known[\s\S]+–/);
    assert.match(await rows.filter({ hasText: "Synthetic Territory 99" }).first().innerText(), /300 sq km tree cover[\s\S]+–/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok((await rate.boundingBox()).height >= 44);
    await axe(page, `state rates at ${viewport.width} px in ${dark ? "dark" : "light"}`);

    await time("7 days").click();
    assert.equal(await part("metric").isVisible(), false);
    assert.match(page.url(), /\?by=rate#7d$/);
    await page.goBack();
    await value("rate-tile", "11");
    await page.goBack();
    await metric("Hotspots").and(part("metric").getByRole("button", { pressed: true })).waitFor();
    assert.equal(await part("count").innerText(), "40", "The Hotspots total includes the unknown state");
    await page.goForward();
    await value("rate-tile", "11");
    await page.reload();
    await value("rate-tile", "11");
    await time("Season").click();
    await rate.and(part("metric").getByRole("button", { pressed: true })).waitFor();
    assert.match(await part("unit").innerText(), /so far$/);

    const archivedFile = /-month\.json$/;
    if (viewport.width === 1440) {
      const firstError = errors.length;
      await page.route(archivedFile, route => route.fulfill({ status: 404, body: "Missing file" }));
      await archive.selectOption("2023-24");
      await value("season-state", "Couldn’t load this past season.");
      assert.equal(await part("count").innerText(), "–");
      assert.equal(await part("rate-tile").isVisible(), false);
      await page.unroute(archivedFile);
      await part("season-retry").click();
      assert.ok(errors.splice(firstError).every(error => error.includes("404")));
    } else {
      await archive.selectOption("2023-24");
    }
    await value("rate-tile", "0");
    assert.match(await part("archive").innerText(), /Past season[\s\S]+part season/);
    assert.match(await part("season-state").innerText(), /4 months are missing/);
    assert.match(await part("states-zero").innerText(), /Satellites pass a few times a day/);
    await part("ranked").getByRole("link", { name: /Demo State/ }).click();
    await value("season-body", "0");
    assert.match(page.url(), /#2023-24$/);
    assert.match(await part("archived-map").getAttribute("href"), /window=2024-02#place=999/);
    assert.ok(!requests.some(request => /demo-(parks|history)\.json$/.test(request.url())));
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
}
