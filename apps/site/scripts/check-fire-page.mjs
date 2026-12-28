import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

const fire = name => "?fire=" + dossierIds[name];
const tidy = text => text.trim().replace(/\s+/g, " ");
const april = (day, time = "08:23") => `2026-04-${day}T${time}:00Z`;

/** The page of one fire: what the newest passes saw, every pass by day, the map, and the fires nearby. */
export async function checkFirePage({ open, url, axe, sizes, only }) {
  const words = async part => tidy(await part.innerText());
  const pixels = async page => {
    await page.waitForLoadState("networkidle");
    return page.locator("[data-canvas]").screenshot({
      style: "[data-stage] > :not([data-canvas]) { visibility: hidden !important; }",
    });
  };
  const starter = async (path, options) => {
    const { page, errors, close } = await open(path, options);
    const part = name => page.locator(`[data-fire-board] [data-${name}]`);
    /** A new document with the fire drawn. */
    const go = async name => {
      await page.goto("about:blank");
      await page.goto(url + fire(name));
      await part("observations").waitFor();
      await page.locator("[data-canvas] canvas").waitFor();
    };
    const done = async (expected = []) => {
      assert.deepEqual(errors.filter(message => !/Failed to load resource.*(503|404)/.test(message)), expected);
      await close();
    };
    return { page, part, go, done };
  };

  /** Move the made-up fire into the seven days of the map, with the later passes that a test asks for. */
  async function recent(page, { coverage, key = "firePass.notSeen.other", ...more } = {}) {
    await page.route("**/events/latest.json", async route => {
      const json = await (await route.fetch()).json();
      await route.fulfill({ json: { ...json, map_as_of: fixtureTime.toISOString() } });
    });
    await page.route(`**/${dossierIds.large}/summary.json`, async route => {
      const json = await (await route.fetch()).json(), days = [10, 11, 12, 13];
      for (const { rows } of [json.dossier.passes, json.dossier.frp]) rows.forEach((row, i) => { row.observed_at = april(days[i]); });
      Object.assign(json, { first_seen: april(10), last_seen: april(13), status: { key, count: 0 } }, more);
      delete json.dossier.meteosat;
      json.dossier.coverage = { delivered_no_detection: coverage?.not_seen_passes?.length ?? 0, missed_or_not_delivered: 0, ...coverage };
      await route.fulfill({ json });
    });
    // Hotspots 1 and 5 of the mark are of another fire, seen an hour ago. Hotspot 2 is of this one.
    await page.route("**/fire-groups.json", async route => {
      const json = await (await route.fetch()).json();
      json.groups[0].members = ["1", "5", "2"];
      await route.fulfill({ json });
    });
    await page.route("**/hotspot-events.json", route => route.fulfill({ json:
      { 1: dossierIds.tracked, 5: dossierIds.tracked, 2: dossierIds.large, 3: dossierIds.sighting } }));
  }
  const beside = { beside_passes: [[april(14, "09:00"), "NOAA-20"]], not_seen_passes: [[april(14, "07:10"), "NOAA-21"]] };

  /** The answer comes first, and the page keeps every fact it had. */
  async function answer() {
    const { page, part, go, done } = await starter(fire("large"));
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("heading", { name: "Possible fire in Example", level: 1 }).waitFor();
    assert.equal(await words(part("headline")), "Last seen 10 Nov 2026");
    assert.equal(await words(part("headline-detail")), "Follow-up ended after seven days. 4 later passes saw no hotspot, "
      + "the newest on 15 Nov, 13:58 IST. Data missing for 1 pass. Check the map for newer heat.");
    assert.match(await words(part("heat")), /^Last heat in this fire 10 Nov 2026, 13:53 Last heat nearby 15 Nov 2026, 12:35 Last heat seen by Meteosat-9 11 Nov 2026, 01:15$/);
    await page.locator("[data-fire-board] summary").filter({ hasText: /^All details/ }).press("Enter");
    assert.match(await words(part("sky")), /Cloud may have hidden heat on 1 pass\. 2 passes had a clear view\./);
    assert.ok(await page.getByText("A satellite can miss a fire. Only people on the ground can confirm one.", { exact: false }).first().isVisible());
    assert.match(await words(part("cutoff")), /^Updated 19 Nov 2026, 13:53 IST/);
    await part("land-section").locator("summary").press("Enter");
    assert.equal(await words(part("land")), "73.1% tree cover · 12% shrubland · 5% grassland");
    assert.match(await words(part("terrain")), /^Height 422–768 m · Slope 5\.3–27\.3° · Slope faces /);
    assert.equal(await part("nearby").isVisible(), false, "Marks hold seven days, so an older fire has no box");

    const position = part("position");
    await position.locator("summary").press("Enter");
    await position.getByRole("button", { name: "Copy position" }).press("Enter");
    await position.getByText("Position copied.").waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /^\d+\.\d{4}, \d+\.\d{4}$/);
    assert.equal(await words(part("position-text")), copied);
    assert.ok((await position.getByRole("link", { name: "Open in maps" }).getAttribute("href")).includes(copied.split(", ")[0]));
    await page.evaluate(() => { navigator.share = async data => { window.shared = data; }; });
    await page.locator("[data-fire-share]").press("Enter");
    const shared = await page.evaluate(() => window.shared);
    assert.ok(shared.url.endsWith(dossierIds.large));
    assert.match(shared.text, /Not confirmed\. Position \d/);
    await position.getByRole("button", { name: "All details", exact: true }).press("Enter");
    assert.equal(await words(page.locator(":focus")), "All details Times and downloads");
    assert.match(await part("open-map").getAttribute("href"), /\?view=/);

    const facts = part("facts"), record = part("record");
    const reports = record.getByText("Agency ground reports", { exact: true });
    await reports.press("Enter");
    await record.getByText("Example Agency · 2000-06-30", { exact: true }).waitFor();
    await record.getByText(/^Each report is the agency’s own statement/).waitFor();
    const reportLink = record.getByRole("link", { name: "Agency ground reports (JSON)" });
    const reportResponse = await page.request.get(await reportLink.getAttribute("href"));
    assert.equal(reportResponse.status(), 200);
    const report = await reportResponse.json();
    assert.equal(report.event_id, dossierIds.large);
    assert.equal(report.reports[0].area_class, "under_1_ha");
    assert.equal(await facts.isVisible(), false, "Less used facts are folded");
    await record.getByText("Times, size and fire ID", { exact: true }).press("Enter");
    assert.match(await words(facts), new RegExp(`Seen 4 times in 3 days Satellites NOAA-21 \\(2\\) and NOAA-20 \\(2\\), run by NOAA and NASA Hotspots 18 `
      + `Area of the satellite pixels [\\d.]+ sq km Position ${copied} Fire ID ${dossierIds.large}$`));
    await part("weather-section").waitFor();
    await part("weather-section").locator("summary").press("Enter");
    await part("weather").getByText("High 34 °C · Wind 12–27 km/h · Lowest humidity 39%").waitFor();
    await record.getByText("All weather values", { exact: true }).press("Enter");
    assert.match(await words(part("all-weather")), /12–27 km\/h.*north-east.*Rain, 72 hours 1\.5 mm/);
    assert.equal(await record.getByRole("link", { name: "Outline (GeoJSON)" }).isVisible(), false);
    await record.getByText("Download", { exact: true }).press("Enter");
    assert.ok(await record.getByRole("link", { name: "Outline (GeoJSON)" }).isVisible());
    const data = record.getByRole("link", { name: "Fire data (JSON)" });
    assert.match(await data.getAttribute("href"), /\/summary\.json$/);
    // A browser opens a file from another host, as on the live site, unless the page saves it.
    await page.route("https://files.example/*", route => route.fulfill({
      status: route.request().url().endsWith("/missing.json") ? 404 : 200,
      headers: { "Access-Control-Allow-Origin": "*" }, json: { id: "from another host" },
    }));
    const before = page.url();
    await data.evaluate(anchor => { anchor.href = "https://files.example/summary.json"; });
    const [saved] = await Promise.all([page.waitForEvent("download"), data.press("Enter")]);
    assert.equal(saved.suggestedFilename(), `fire-${dossierIds.large}.json`);
    assert.deepEqual(JSON.parse(await readFile(await saved.path(), "utf8")), { id: "from another host" });
    await record.getByText("Download ready.", { exact: true }).waitFor();
    const shape = record.getByRole("link", { name: "Outline (GeoJSON)" });
    await shape.evaluate(anchor => { anchor.href = "https://files.example/missing.json"; });
    await shape.press("Enter");
    await record.getByText("Download unavailable. Select the link again to open the file directly.", { exact: true }).waitFor();
    assert.equal(page.url(), before, "The fire stays open");
    await record.getByText("Setting near the hotspots", { exact: true }).press("Enter");
    await record.getByText(/^2 km to under 5 km\. The band uses the shortest distance/).waitFor();
    assert.match(await record.getByRole("link", { name: "GHSL methods and validation" }).getAttribute("href"), /doi\.org\//);
    await record.getByText("Meteosat-9 heat detections", { exact: true }).press("Enter");
    await record.getByText("Demonstration", { exact: true }).waitFor();
    await record.locator("summary").filter({ hasText: /^View 15-minute readings$/ }).press("Enter");
    assert.equal(await record.getByRole("table", { name: "View 15-minute readings" }).getByRole("row").count(), 49);
    await record.getByText("Sources and credits", { exact: true }).press("Enter");
    await record.getByRole("link", { name: "Terrain licence" }).waitFor();

    await page.goto(url + fire("alias"));
    await page.getByText("The fire you asked for is now part of this one.").waitFor();
    assert.ok(page.url().endsWith(dossierIds.large), "A merged fire opens at its new address");
    await page.goto(url + fire("olderLarge"));
    await part("observations").waitFor();
    assert.equal(await words(part("headline")), "Last seen 8 Jan 2025", "A fire of a past season shows its date");
    assert.equal(await words(part("headline-detail")), "Later pass details are unavailable. Check the map for newer heat.");
    assert.equal(await part("pictures").isVisible(), false, "An old fire without pictures has no empty section");
    await page.locator("[data-canvas] canvas").waitFor();
    // One pass has nothing to step through.
    await go("sighting");
    assert.ok(await page.getByRole("button", { name: "Earlier sighting" }).isHidden());
    assert.deepEqual((await part("days").getByRole("row").allInnerTexts()).slice(0, 2).map(tidy),
      ["Day Passes Hotspots", "7 Nov 1 here 3"]);
    assert.ok(await page.getByRole("button", { name: "Hide the pass", exact: true }).isVisible());
    // Older records keep the combined outline in a file of its own, so the page draws twice.
    await page.route(`**/${dossierIds.tracked}/summary.json`, async route => {
      const json = await (await route.fetch()).json();
      delete json.dossier.overview;
      await route.fulfill({ json });
    });
    const outline = page.waitForResponse(response => response.url().endsWith(`/${dossierIds.tracked}/outline.geojson`) && response.ok());
    await go("tracked");
    await (await outline).finished();
    assert.equal(await page.locator("[data-canvas] canvas").count(), 1, "The older outline updates the same map");
    for (const id of [dossierIds.absent, "not-an-id"]) {
      await page.goto(url + "fires/?id=" + id);
      await page.getByText("There is no page for this fire ID.").waitFor();
    }
    await done(["https://files.example/summary.json", "https://files.example/missing.json"]);
  }

  async function oldRecords() {
    const { page, close } = await open("fires/", {}, "[data-fire-list]");
    try {
      await page.route("**/events/latest.json", async route => {
        const response = await route.fetch();
        const pointer = await response.json();
        delete pointer.events.directory;
        await route.fulfill({ response, json: pointer });
      }, { times: 1 });
      await page.route(`**/${dossierIds.retired}/summary.json`, route => route.fulfill({ status: 404 }));
      await page.goto(url + "fires/#season");
      await page.reload();
      await page.locator(`[data-fire-rows] a[href*="fire=${dossierIds.large}"]`).waitFor();

      const stale = "v/" + "e".repeat(64) + "/events/id/";
      let checkpoints = 0;
      await page.route("**/events/latest.json", route => {
        if (++checkpoints > 1) return route.continue();
        return route.fulfill({ json: { events: { schema_version: 1, id_index: stale } } });
      });
      await page.route(`**/${stale}*`, route => route.abort("failed"));
      await page.goto(url + fire("large"));
      const board = page.locator("[data-fire-board]");
      await board.getByRole("heading", { name: "Possible fire in Example", level: 1 }).waitFor();
      await board.locator("[data-observations]").waitFor();
      assert.equal(checkpoints, 2, "A pruned shard refreshes the pinned checkpoint once");
      await page.unroute("**/events/latest.json");

      const pictures = board.locator("summary").filter({ hasText: /^Daily pictures from NASA$/ });
      const after = board.getByRole("region", { name: "After the last detection" });
      const details = board.locator("summary").filter({ hasText: /^All details/ });
      for (const [day, pending] of [["2026-11-09T10:00:00Z", true], ["2026-11-10T00:00:00Z", false]]) {
        await page.clock.setFixedTime(new Date(day));
        await page.goto(url + fire("tracked"));
        await board.locator("[data-observations]").waitFor();
        await details.waitFor();
        await details.press("Enter");
        await board.locator("[data-fire-details][open]").waitFor();
        await pictures.waitFor();
        await pictures.press("Enter");
        if (pending) {
          await after.getByText("You can request images after this date has ended in UTC.").waitFor();
          assert.equal(await after.getByRole("button").count(), 0);
        } else {
          await after.getByRole("button", { name: "Show VIIRS true colour (NOAA-20)" }).waitFor();
        }
      }
    } finally {
      await close();
    }
  }

  /** Each day opens to its passes, and a chosen pass draws its outline. All of it works from the keyboard. */
  async function days() {
    const { page, part, done } = await starter(fire("large"));
    const table = part("days").getByRole("table", { name: "Satellite passes by day" });
    const button = name => page.getByRole("button", { name, exact: true });
    const day = name => table.getByRole("button", { name, exact: true });
    const passes = async name => (await table.getByRole("group", { name: `Passes on ${name}` }).locator("> :not([data-pass-totals])").allInnerTexts()).map(tidy);
    await page.locator("[data-canvas] canvas").waitFor();
    assert.equal(await words(part("seen")), "First seen 7 Nov 2026, 13:53 · 18 hotspots in 4 passes");
    const rows = (await table.locator("tbody tr:has(th):visible").allInnerTexts()).map(tidy);
    assert.deepEqual(rows.slice(0, 4), ["7 Nov 1 here 3", "8 Nov 1 here 4", "9 Nov 1 here 5", "10 Nov 1 here 6"]);
    assert.match(rows.at(-1), /12.*15 Nov No heat here · 1 nearby 0/);
    assert.match(await part("passes-note").textContent(), /^Nearby and None count only later passes\. Nearby heat may be a different fire\./);

    const chosen = page.locator("[data-chosen]"), newest = await pixels(page);
    assert.match(await words(chosen), /10 Nov, 13:53 IST.*Pass 4 of 4/);
    assert.ok(await button("Later sighting").isDisabled());
    const text = table.locator("[data-pass][aria-pressed=true] .who");
    const selected = await text.boundingBox();
    await button("Earlier sighting").press("Enter");
    const sameRow = table.locator('[data-pass="3"] .who');
    assert.equal((await sameRow.boundingBox()).x, selected.x, "Selecting a pass keeps its name aligned");
    await button("Later sighting").press("Enter");
    await day("7 Nov").press("Enter");
    assert.equal(await day("7 Nov").getAttribute("aria-expanded"), "true");
    assert.deepEqual(await passes("7 Nov"), ["13:53 NOAA-20 3 hotspots"]);
    assert.equal(await table.getByRole("group", { name: "Passes on 7 Nov" }).locator("button").evaluate(node => node.offsetHeight), 44);
    assert.equal(await table.getByRole("group", { name: "Passes on 7 Nov" }).locator("[data-pass-totals]").innerText(), "Here 1 · Nearby – · None –");
    await table.getByRole("button", { name: /^13:53 NOAA-20.*3 hotspots$/ }).press("Enter");
    assert.equal(await words(chosen), "7 Nov, 13:53 IST NOAA-20 · 3 hotspots · Pass 1 of 4");
    assert.ok(await button("Earlier sighting").isDisabled());
    const first = await pixels(page);
    assert.ok(!first.equals(newest), "The first pass changes the map");
    await button("Later sighting").press("Enter");
    assert.equal(await words(chosen), "8 Nov, 13:53 IST NOAA-21 · 4 hotspots · Pass 2 of 4");
    assert.ok(!(await pixels(page)).equals(first), "The next pass changes the map");
    await button("All passes").press("Enter");
    assert.equal(await words(button("All passes")), "All passes");
    assert.match(await words(chosen), /All passes.*4 passes/);
    assert.equal(await button("All passes").evaluate(node => node === document.activeElement), true, "The keyboard keeps its place");
    const all = await pixels(page);
    assert.ok(!all.equals(first), "All passes change the map");
    await table.getByRole("button", { name: /12.*15 Nov/ }).press("Enter");
    assert.deepEqual((await table.getByRole("group", { name: /Passes on 12.*15 Nov/ }).locator("p:not([data-pass-totals])").allInnerTexts()).map(tidy).slice(-4),
      ["02:11 NOAA-21 No hotspot", "12:35 NOAA-21 Heat nearby", "13:09 NOAA-20 No hotspot", "13:58 NOAA-21 No hotspot"]);
    assert.match(await table.getByRole("group", { name: /Passes on 12.*15 Nov/ }).locator("[data-pass-totals]").last().innerText(), /Here 0 · Nearby 1 · None 3/);
    assert.ok((await pixels(page)).equals(all), "A day without heat here leaves the map as it is");
    await button("See all 9 passes").press("Enter");
    assert.equal(await table.getByRole("group").count(), 6);
    await table.getByRole("button", { name: /^13:53 NOAA-20.*5 hotspots$/ }).press("Enter");
    assert.equal(await words(chosen), "9 Nov, 13:53 IST NOAA-20 · 5 hotspots · Pass 3 of 4");
    await axe(page, "passes of a fire", "[data-fire-board] [data-observations]");
    await button("Hide the passes").press("Enter");
    assert.equal(await table.getByRole("group").count(), 0);
    await done();
  }

  /** What the page says first depends on the newest pass, and never on more than the record holds. */
  async function headlines() {
    const { page, part, go, done } = await starter(fire("sighting"));
    const say = async options => {
      await page.unroute("**/events/latest.json");
      await page.unroute(`**/${dossierIds.large}/summary.json`);
      await recent(page, options);
      await go("large");
      return [await words(part("headline")), await words(part("headline-detail"))];
    };
    const none = [[april(13, "19:40"), "NOAA-20"], [april(13, "20:30"), "NOAA-21"]];
    assert.deepEqual(await say({ coverage: { not_seen_passes: none } }), ["Last 2 passes saw no hotspot", "Overnight on 14 Apr · 01:10 and 02:00 IST"]);
    assert.deepEqual(await say({ coverage: beside }), ["Heat seen nearby on 14 Apr, 14:30", "It may be a different fire. No later result yet."]);
    assert.deepEqual(await say({ key: "fireEvent.seenLastPass", coverage: {} }), ["Heat seen here on 13 Apr, 13:53", "No later result yet."]);
    assert.deepEqual(await say({ key: "firePass.noData.one", coverage: { not_seen_passes: none, missed_or_not_delivered: 1 } }),
      ["No data from the latest pass", "Data missing for 1 pass. Newest result: no hotspot on 14 Apr, 02:00 IST."]);
    assert.deepEqual(await say({ coverage: { not_seen_passes: none, delivered_no_detection: 70 } }),
      ["70 later passes saw no hotspot", "Since 13 Apr, 13:53 IST. The newest was on 14 Apr, 02:00."]);
    await done();
  }

  /** The other fires on the same mark have a list of their own, and their hotspots stay out of this fire. */
  async function nearby() {
    const { page, part, go, done } = await starter(fire("sighting"));
    await recent(page, { coverage: beside });
    await go("large");
    const list = part("nearby"), rows = list.getByRole("link");
    await list.waitFor();
    await list.locator("summary").press("Enter");
    await rows.first().waitFor();
    assert.deepEqual((await rows.allInnerTexts()).map(tidy), ["Demo District · 14 Apr, 14:30 2 hotspots"]);
    assert.ok((await rows.first().getAttribute("href")).endsWith(dossierIds.tracked));
    assert.match(await words(list), /Their hotspots are not counted here\./);
    const key = page.locator("[data-legend]");
    await key.getByText("Other heat nearby").waitFor();
    assert.match(await words(key), /This fire, 1–3 days.*Earlier passes.*Other heat nearby/);
    assert.match(await words(part("seen")), /18 hotspots in 4 passes(?: · Seen over .*?)?$/, "The other fire adds nothing to this one");
    assert.match(await words(part("days")), /No heat here · 1 nearby\b/, "Nearby heat leaves the pass count unchanged");
    await axe(page, "a fire with others nearby", "[data-fire-board] [data-observations]");
    const withOthers = await pixels(page);

    // The mark rolled away: no box, and nothing on the map.
    await page.unroute("**/hotspot-events.json");
    await page.route("**/hotspot-events.json", route => route.fulfill({ json: {} }));
    const rolledAway = async route => {
      const json = await (await route.fetch()).json();
      delete json.groups[0].event;
      await route.fulfill({ json });
    };
    await page.route("**/fire-groups.json", rolledAway);
    await go("large");
    await list.waitFor({ state: "hidden" });
    assert.doesNotMatch(await words(key), /Other heat nearby/);
    await page.unroute("**/fire-groups.json", rolledAway);
    assert.ok(!(await pixels(page)).equals(withOthers), "The map takes away the nearby heat");

    // A list that does not load can be asked for again.
    await page.unroute("**/hotspot-events.json");
    await page.route("**/hotspot-events.json", route => route.fulfill({ status: 503 }));
    await go("large");
    const again = page.locator(".again").filter({ hasText: "Couldn’t check for nearby fires." });
    await again.waitFor();
    assert.equal(await list.isVisible(), false);
    await page.unroute("**/hotspot-events.json");
    await page.route("**/hotspot-events.json", route => route.fulfill({ json: { 1: dossierIds.tracked, 5: dossierIds.sighting, 2: dossierIds.large } }));
    await again.getByRole("button", { name: "Try again" }).press("Enter");
    await rows.nth(1).waitFor();
    assert.equal(await list.getByRole("heading").evaluate(node => node === document.activeElement), true);
    await done();
  }

  async function laterPasses() {
    const { page, part, go, done } = await starter(fire("sighting"));
    await recent(page, { coverage: {
      not_seen_passes: [[april(13, "14:30"), "NOAA-21"], [april(14, "07:10"), "NOAA-21"]],
      beside_passes: [[april(13, "15:30"), "NOAA-20"]],
    } });
    await go("large");
    const table = part("days").getByRole("table");
    const heat = table.getByRole("group", { name: "Passes on 13 Apr" });
    const rest = heat.getByRole("button", { name: "See 2 later passes" });
    const later = heat.locator(".is-later:visible");
    assert.equal(await heat.locator("[data-pass]:visible").count(), 1);
    assert.equal(await later.count(), 0);
    await rest.press("Enter");
    assert.equal(await later.count(), 2);
    assert.equal(await rest.count(), 0);
    assert.ok(await later.first().evaluate(row => row === document.activeElement));
    for (const day of ["12 Apr", "14 Apr"]) await table.getByRole("button", { name: day, exact: true }).press("Enter");
    assert.equal(await table.getByRole("button", { name: /See .* later pass/ }).count(), 0);
    await done();
  }

  /** On a phone the answer, the days and the map follow each other. Long names and large text stay inside. */
  async function small() {
    for (const [width, size] of [[sizes.phone.width, "100%"], [320, "100%"], [320, "200%"]]) {
      const { page, part, go, done } = await starter(fire("sighting"), { viewport: { width, height: 700 }, colorScheme: "dark" });
      await recent(page, { coverage: beside, district_name: "Northern Experimental District and River Survey District" });
      await page.addInitScript(size => addEventListener("DOMContentLoaded", () => { document.documentElement.style.setProperty("font-size", size, "important"); }), size);
      await go("large");
      await part("nearby-preview").filter({ hasText: /^1$/ }).waitFor();
      await page.getByRole("button", { name: "See all 6 passes" }).press("Enter");
      await page.locator("main details").evaluateAll(rows => rows.forEach(row => { row.open = true; }));
      const { wide, tops } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth,
        tops: ["canvas", "fire-steps", "fire-key-summary", "newest", "passes", "position", "nearby", "weather-section", "land-section", "record"]
          .map(name => document.querySelector(`[data-fire-map] [data-${name}]`).getBoundingClientRect().top) }));
      assert.ok(wide <= width, `One fire reflows to ${wide}px at ${width}px and ${size}`);
      assert.deepEqual(tops, tops.toSorted((a, b) => a - b), `The order of the page at ${width}px`);
      const stepper = await page.locator("[data-fire-steps]").boundingBox();
      assert.equal(stepper.width, width, "The stepper fills the phone");
      await axe(page, `one fire at ${width}px, text ${size}`, "[data-fire-board] [data-observations]");
      // A chosen pass brings the map into view.
      await page.getByRole("button", { name: /^13:53 NOAA-20.*3 hotspots$/ }).press("Enter");
      await page.waitForFunction(() => { const { top, bottom } = document.querySelector("[data-canvas]").getBoundingClientRect(); return top >= 0 && bottom <= innerHeight; });
      await done();
    }
  }

  /** Nothing moves far while the parts of the page come one after another. */
  async function still() {
    for (const viewport of [sizes.phone, sizes.desktop]) {
      const { page, part, done } = await starter(fire("sighting"), { viewport });
      await recent(page, { coverage: beside });
      await page.addInitScript(() => {
        window.moved = 0;
        new PerformanceObserver(list => { for (const shift of list.getEntries()) if (!shift.hadRecentInput) window.moved += shift.value; })
          .observe({ type: "layout-shift", buffered: true });
      });
      let asked = 0;
      await page.route("**/published/**", async route => {
        await new Promise(resolve => setTimeout(resolve, 120 + 25 * Math.min(12, asked++)));
        await route.fallback();
      });
      await page.goto("about:blank");
      await page.goto(url + fire("large"));
      await part("nearby-preview").filter({ hasText: /^1$/ }).waitFor();
      await page.waitForLoadState("networkidle");
      const moved = await page.evaluate(() => window.moved);
      assert.ok(moved < .05, `One fire moves ${moved.toFixed(3)} at ${viewport.width} px`);
      await done();
    }
  }

  const checks = { answer, days, headlines, nearby, laterPasses, small, still, oldRecords };
  for (const [name, check] of Object.entries(checks)) if (!only || only.includes(name)) await check();
}
