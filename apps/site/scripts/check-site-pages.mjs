import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";

async function checkDesign(page, axe, label) {
  const charts = page.locator(".data-specimen");
  assert.ok(await charts.getByText("1,90,010", { exact: true }).isVisible());
  assert.ok(await charts.getByRole("figure", { name: "Season comparison", exact: true }).isVisible());
  const tables = charts.getByText("View data table", { exact: true });
  assert.equal(await tables.count(), 5);
  for (const summary of await tables.all()) await summary.press("Enter");
  assert.equal(await charts.getByRole("table").count(), 5);
  await axe(page, `chart tables on ${label}`, ".data-specimen");
  for (const summary of await tables.all()) await summary.press("Enter");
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

  assert.equal(await page.locator("main picture").count(), 0);
  const legend = page.getByRole("region", { name: "Map interface and symbols" }).getByText("Map legend", { exact: true });
  await legend.press("Enter");
  assert.equal(await page.getByText("Confidence and selection", { exact: true }).isVisible(), false);
  await legend.press("Enter");
  assert.equal(await page.getByText("Confidence and selection", { exact: true }).isVisible(), true);

  const statePicker = page.getByRole("combobox", { name: "Map state to preview" });
  for (const state of ["loading", "empty", "delayed", "no-results", "error"]) {
    await statePicker.selectOption(state);
    const specimen = page.locator(`[data-map-state="${state}"]`);
    assert.equal(await specimen.isVisible(), true);
  }
  const retry = page.locator("[data-state-specimen]").getByRole("button", { name: "Retry" });
  await retry.focus();
  await page.keyboard.press("Enter");
  assert.equal(await statePicker.inputValue(), "loading");
  assert.equal(await statePicker.evaluate(select => select === document.activeElement), true);
}

async function checkTourStill(page, id, colorScheme) {
  const panel = page.locator(`#tour-${id}`);
  const selector = `#tour-${id} [data-tour-still] img`;
  const image = page.locator(selector);
  const file = `${id}${colorScheme === "dark" ? "-dark" : ""}.webp`;
  await panel.locator("figure").scrollIntoViewIfNeeded();
  await image.waitFor({ state: "visible" });
  assert.ok(await image.isVisible(), `${file} is visible`);
  assert.ok(await panel.locator("figcaption").isVisible(), `${file} has a visible caption`);
  await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(({ selector, file }) => {
    const image = document.querySelector(selector);
    return image.complete && image.naturalWidth > 0 && image.currentSrc.endsWith(`/media/tour/${file}`);
  }, { selector, file });
}

const section = {
  "agency/": "For agencies",
  "agency/deploy/": "Self-hosting",
  "agency/integrate/": "Feed and GIS integration",
  "data/": "Data",
  "design/": "Atlas design system",
  "privacy/": "Privacy notice",
  "terms/": "Terms of use",
  "404.html": "Page unavailable",
};

export async function checkSitePages({ open, url, axe, sizes }) {
  for (const [path, name] of Object.entries(section)) {
    for (const [size, viewport] of Object.entries(sizes)) {
      for (const colorScheme of ["light", "dark"]) {
        const label = `${name} ${viewport.width} ${colorScheme}`;
        const phone = size === "phone";
        const { page, errors, requests, bytes, close } = await open(path, { viewport, colorScheme, measure: phone,
          deviceScaleFactor: phone ? 2 : 1 }, "h1");
        if (path === "data/") await page.getByRole("link", { name: "Publication rights (JSON)" }).waitFor();
        await page.waitForLoadState("networkidle");
        await page.evaluate(() => document.fonts.ready);
        const notice = page.locator("[data-public-notice]");
        assert.match(await notice.innerText(), /Not an official government service\./);
        assert.equal(await notice.getByRole("link", { name: "112", exact: true }).getAttribute("href"), "tel:112");
        assert.doesNotMatch(await page.locator("body").innerText(), /\balert\b|undefined|NaN/);
        if (phone) {
          const initial = await bytes();
          assert.ok(initial > 0 && initial <= 250_000, `${label}: ${initial} bytes first view`);
        }
        const ids = await page.locator("[id]").evaluateAll(nodes => nodes.map(node => node.id));
        assert.equal(new Set(ids).size, ids.length, `${label} has duplicate IDs`);
        const links = await page.locator("a[href]").evaluateAll(anchors => anchors.map(link => link.href));
        for (const link of new Set(links)) {
          const target = new URL(link);
          if (target.origin !== new URL(url).origin) continue;
          assert.ok(target.href.startsWith(url), `${path} links outside the base: ${link}`);
          if (target.pathname === new URL(page.url()).pathname) {
            if (target.hash) assert.ok(ids.includes(decodeURIComponent(target.hash.slice(1))), `${path} links to a missing anchor: ${link}`);
          } else {
            assert.equal((await page.request.get(link)).status(), 200, `${path} links to a missing file: ${link}`);
          }
        }
        if (phone) {
          assert.ok(await page.locator("th, td").evaluateAll(cells => cells.every(cell =>
            getComputedStyle(cell).overflowWrap === "normal")), `${label} keeps words intact in tables`);
        }
        await axe(page, label);
        if (path === "agency/") {
          assert.ok(await page.evaluate(() => performance.getEntriesByType("resource")
            .every(entry => !entry.name.includes("/media/tour/"))), `${label} defers tour media`);
          await checkTourStill(page, "monitor", colorScheme);
          assert.ok(await page.getByText("The agency edition is not ready for real use.").isVisible());
          assert.deepEqual(await page.locator("main .page-actions").first().getByRole("link").allInnerTexts(),
            ["Find your state or district", "Download the data"]);
          assert.deepEqual(await page.locator("#implementation dl").evaluateAll(lists =>
            lists.map(list => [list.previousElementSibling.textContent, list.childElementCount])),
          [["Implemented", 5], ["Planned", 3]]);
        }
        if (path === "agency/integrate/" && phone) {
          const tables = page.locator('[data-stacked="key-value"] table, [data-stacked="sortable"] table');
          assert.ok(await tables.count(), "Integration has a stacked table");
          assert.ok(await tables.evaluateAll(nodes => nodes.every(table => table.caption.offsetWidth >= table.clientWidth - 1)),
            "Every stacked caption spans its table");
        }
        if (path === "404.html") {
          assert.equal(await page.locator("header [aria-current]").count(), 0);
          const recovery = page.getByRole("navigation", { name: "Find your way back" });
          assert.deepEqual(await recovery.getByRole("link").allTextContents(), ["Fire Map", "Places", "Fire pages", "Data"]);
          await page.locator("[data-open-site-search]").press("Enter");
          await page.getByRole("dialog").waitFor();
          await page.keyboard.press("Escape");
          await page.getByRole("dialog").waitFor({ state: "hidden" });
        }
        if (path === "terms/") {
          const emergency = page.locator("main a[href='tel:112']");
          assert.ok(await emergency.evaluate(anchor => {
            const punctuation = document.createRange();
            punctuation.setStart(anchor.nextSibling, 0);
            punctuation.setEnd(anchor.nextSibling, 1);
            return Math.abs(anchor.getBoundingClientRect().right - punctuation.getBoundingClientRect().left) < 2;
          }));
        }
        if (path === "terms/" || path === "privacy/") {
          const contents = page.getByRole("navigation", { name: "On this page" });
          if (phone) await page.locator("main summary").press("Enter");
          await contents.getByRole("link").first().press("Enter");
          assert.ok(new URL(page.url()).hash, "Legal contents links target the section");
        }
        if (path === "data/" && phone) {
          const picker = page.getByRole("button", { name: "Browse daily and monthly downloads" });
          assert.ok(!requests.some(request => request.url().endsWith("/downloads.json")), "The archive waits for the picker");
          const rights = page.getByRole("table", { name: "Published source terms and credits" });
          await rights.getByText("Contains modified Copernicus Sentinel data 2025–2026.").waitFor();
          const snapshot = page.getByRole("link", { name: "Last 24 hours (GeoJSON)" });
          assert.match(await snapshot.getAttribute("href"), /\/hotspots-24h\.geojson$/);
          assert.match(await snapshot.locator("..").innerText(), /KB gzip/);
          await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
          const gis = page.getByRole("region", { name: "Add Fire Map data to GIS" });
          const endpoint = await gis.getByRole("link").getAttribute("href");
          await gis.getByRole("button", { name: "Copy URL" }).press("Enter");
          await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, endpoint);
          await picker.press("Enter");
          const csv = page.getByRole("link", { name: "Hotspots (CSV)" });
          await csv.waitFor();
          assert.match(await csv.getAttribute("href"), /\/daily\/\d{4}-\d{2}-\d{2}\/points\.csv$/);
          assert.match(await page.getByRole("link", { name: "Notice, licence and credits (TXT)" }).getAttribute("href"), /\/daily\/[^/]+\/README\.txt$/);
          await page.getByRole("combobox", { name: "Period", exact: true }).selectOption("monthly");
          assert.match(await csv.getAttribute("href"), /\/monthly\/\d{4}-\d{2}\/points\.csv$/);
          await picker.press("Enter");
          await picker.press("Enter");
          assert.equal(requests.filter(request => request.url().endsWith("/downloads.json")).length, 1);
          assert.ok(!requests.some(request => request.url().endsWith("/manifest.json")), "The picker uses the download inventory");
          await page.getByRole("combobox", { name: "Area", exact: true }).selectOption("999");
          await page.getByRole("combobox", { name: "District", exact: true }).selectOption("9999");
          const district = page.getByRole("link", { name: "Demo District summary (JSON)" });
          assert.match(await district.getAttribute("href"), /\/areas\/district\/9999\/summary\.json$/);
          await page.getByRole("link", { name: /Demo District .* season \(JSON\)/ }).waitFor();
          await axe(page, "Archive and district picker");
        }
        if (path === "design/") await checkDesign(page, axe, label);
        assert.deepEqual(errors, [], label);
        await close();
      }
    }
    const { page, close } = await open(path, { viewport: { width: 320, height: 700 } }, "h1");
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 320, `${path} reflows to ${width}px`);
    await close();
  }

  {
    const { page, requests, close } = await open("data/", { viewport: sizes.phone }, "h1");
    await page.locator("[data-count-week]:visible").waitFor();
    await page.route("**/published/latest.json", async route => {
      const pointer = await (await route.fetch()).json();
      delete pointer.areas;
      pointer.map_budget.points_24h_gzip_bytes = 60_001;
      await route.fulfill({ json: pointer });
    });
    const first = requests.length;
    await page.reload();
    const loadCounts = page.getByRole("button", { name: "Load snapshot counts" });
    const getPoints = () => requests.slice(first).filter(request => request.url().endsWith("/hotspots-24h.geojson"));
    await loadCounts.waitFor();
    assert.equal(getPoints().length, 0, "A large points file waits for the reader");
    await loadCounts.press("Enter");
    await page.locator("[data-count-week]:visible").waitFor();
    assert.equal(getPoints().length, 1);
    await close();
  }

  for (const colorScheme of ["light", "dark"]) {
    const { page: tour, errors, close } = await open("agency/", { viewport: sizes.phone, colorScheme }, "h1");
    const tabs = tour.getByRole("tablist", { name: "Agency product tour" });
    const opposite = colorScheme === "light" ? "dark" : "light";
    for (const [id, title] of [["monitor", "Control room"], ["review", "Field app"], ["analyse", "Dashboard and exports"]]) {
      const tab = tabs.getByRole("tab", { name: title });
      assert.equal(await tab.getAttribute("aria-selected"), "true");
      await checkTourStill(tour, id, colorScheme);
      const panel = tour.getByRole("tabpanel", { name: title });
      const video = panel.locator("video");
      const clip = panel.getByRole("button", { name: `Play clip (${title.toLowerCase()})` });
      const pause = panel.getByRole("button", { name: `Pause clip (${title.toLowerCase()})` });
      assert.equal(await video.getAttribute("src"), null);
      await clip.press("Enter");
      await pause.waitFor();
      assert.ok((await video.getAttribute("src")).endsWith(`/media/tour/${id}${colorScheme === "dark" ? "-dark" : ""}.webm`));
      await pause.press("Enter");
      assert.equal(await video.evaluate(element => element.paused), true);
      await tour.evaluate(theme => { document.documentElement.dataset.theme = theme; }, opposite);
      await checkTourStill(tour, id, opposite);
      assert.ok(await video.isHidden());
      await tour.evaluate(() => { delete document.documentElement.dataset.theme; });
      await checkTourStill(tour, id, colorScheme);
      await tab.press("ArrowRight");
    }
    assert.deepEqual(errors, []);
    await close();
  }
  console.log("Tour stills, theme overrides and keyboard clip playback passed");

  {
    const { page, close } = await open("agency/", { viewport: sizes.phone }, "h1");
    const opener = page.getByRole("button", { name: "Search place or fire ID" });
    const dialog = page.getByRole("dialog", { name: "Search Open FIMRA" });
    const field = dialog.getByRole("combobox", { name: "Place name or fire ID" });
    const focus = page.locator(":focus");
    await opener.press("Enter");
    await field.and(focus).waitFor();
    await page.keyboard.press("Tab");
    assert.equal(await focus.innerText(), "Close");
    await page.keyboard.press("Shift+Tab");
    await field.and(focus).waitFor();
    await page.keyboard.press("Escape");
    await opener.and(focus).waitFor();
    await page.keyboard.press("Control+k");
    await field.fill("IN-2026-CG-0418");
    await dialog.getByText("Enter the full fire ID.").waitFor();
    await field.fill(dossierIds.large);
    await dialog.getByRole("option", { name: new RegExp(dossierIds.large) }).waitFor();
    await field.fill(dossierIds.absent);
    await dialog.getByText("No matching fire ID.", { exact: true }).waitFor();
    assert.equal(await dialog.getByRole("option").count(), 0);
    await field.fill("not a place");
    await dialog.getByText("No places found.", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await opener.and(focus).waitFor();
    await page.locator("#main").focus();
    await page.keyboard.press("/");
    await field.fill("demo");
    const options = dialog.getByRole("option");
    await options.nth(1).waitFor();
    await axe(page, "Global search", "#site-search-dialog");
    await field.press("ArrowUp");
    assert.equal(await field.getAttribute("aria-activedescendant"), await options.last().getAttribute("id"));
    await field.press("ArrowDown");
    assert.equal(await field.getAttribute("aria-activedescendant"), await options.first().getAttribute("id"));
    await field.fill("Demo District");
    const match = options.filter({ hasText: /^Demo District/ }).first();
    await match.waitFor();
    await field.press("ArrowDown");
    assert.equal(await field.getAttribute("aria-activedescendant"), await match.getAttribute("id"));
    await field.press("Enter");
    await page.waitForURL(url + "places/demo-state-999/demo-district-9999/");
    await page.getByRole("heading", { name: "Demo District", exact: true, level: 1 }).waitFor();
    await close();
  }

  const { page, close } = await open("agency/", { javaScriptEnabled: false, viewport: sizes.phone, colorScheme: "dark" }, "h1");
  await checkTourStill(page, "monitor", "dark");
  await page.locator('header summary[aria-label="Menu"]').press("Enter");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "About the data" }).press("Enter");
  await page.waitForURL(url + "methods/");
  assert.equal(await page.locator("[data-theme-switch]:visible").count(), 0);
  await page.getByRole("heading", { name: "About the data", level: 1 }).waitFor();
  assert.equal(await page.locator("[data-public-notice] a").getAttribute("href"), "tel:112");

  const software = await page.request.get(url + "licenses/third-party.txt");
  assert.equal(software.status(), 200);
  const licences = await software.text();
  for (const name of ["flatgeobuf", "maplibre-gl", "pmtiles", "satellite.js"]) {
    assert.ok(licences.includes(`\n${name}@`), `Missing licence for ${name}`);
  }
  assert.match(licences, /Apache License/);
  assert.match(licences, /Protomaps LLC/);
  await close();
}
