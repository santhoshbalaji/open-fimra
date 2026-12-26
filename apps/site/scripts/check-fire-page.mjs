import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

const fire = name => "fires/?id=" + dossierIds[name];
const tidy = text => text.trim().replace(/\s+/g, " ");
const april = (day, time = "08:23") => `2026-04-${day}T${time}:00Z`;

/** The page of one fire: what the newest passes saw, every pass by day, the map, and the fires nearby. */
export async function checkFirePage({ open, url, axe, sizes, only }) {
  const words = async part => tidy(await part.innerText());
  const pixels = page => page.locator("[data-drawn] canvas").evaluate(canvas => canvas.toDataURL());
  const starter = async (path, options) => {
    const { page, errors, close } = await open(path, options);
    const part = name => page.locator(`[data-fire-board] [data-${name}]`);
    /** A new document with the fire drawn. */
    const go = async name => {
      await page.goto("about:blank");
      await page.goto(url + fire(name));
      await part("observations").waitFor();
      await page.locator("[data-drawn] canvas").waitFor();
    };
    const done = async () => {
      assert.deepEqual(errors.filter(message => !/Failed to load resource.*(503|404)/.test(message)), []);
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
    assert.match(await words(part("heat")), /^Last heat nearby 15 Nov 2026, 12:35 Last heat in this fire 10 Nov 2026, 13:53 Last heat seen by Meteosat-9 11 Nov 2026, 01:15$/);
    assert.match(await words(part("newest")), /Cloud may have hidden heat on 1 pass\. 2 passes had a clear view\. .*Only people on the ground can confirm one\./);
    assert.match(await words(part("cutoff")), /^Updated 19 Nov 2026, 13:53 IST/);
    assert.equal(await words(part("land")), "73.1% tree cover · 12% shrubland · 5% grassland");
    assert.match(await words(part("terrain")), /^Height 422–768 m · Slope 5\.3–27\.3° · Slope faces /);
    assert.equal(await part("nearby").isVisible(), false, "Marks hold seven days, so an older fire has no box");

    const position = part("position");
    await position.getByRole("button", { name: "Copy position" }).press("Enter");
    await position.getByText("Position copied.").waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /^\d+\.\d{4}, \d+\.\d{4}$/);
    assert.equal(await words(part("position-text")), copied);
    assert.ok((await position.getByRole("link", { name: "Open in maps" }).getAttribute("href")).includes(copied.split(", ")[0]));
    await page.evaluate(() => { navigator.share = async data => { window.shared = data; }; });
    await position.getByRole("button", { name: "Share" }).press("Enter");
    const shared = await page.evaluate(() => window.shared);
    assert.ok(shared.url.endsWith(dossierIds.large));
    assert.match(shared.text, /Not confirmed\. Position \d/);

    const facts = part("facts"), record = part("record");
    assert.equal(await facts.isVisible(), false, "Less used facts are folded");
    await record.getByText("Times, size and fire ID", { exact: true }).press("Enter");
    assert.match(await words(facts), new RegExp(`Seen 4 times in 3 days Satellites NOAA-21 \\(2\\) and NOAA-20 \\(2\\), run by NOAA and NASA Hotspots 18 `
      + `Area of the satellite pixels [\\d.]+ sq km Position ${copied} Fire ID ${dossierIds.large}$`));
    await part("weather").getByText("High 34 °C · Wind 12–27 km/h · Lowest humidity 39%").waitFor();
    await record.getByText("All weather values", { exact: true }).press("Enter");
    assert.match(await words(part("all-weather")), /12–27 km\/h.*north-east.*Rain, 72 hours 1\.5 mm/);
    assert.equal(await record.getByRole("link", { name: "Outline (GeoJSON)" }).isVisible(), false);
    await record.getByText("Download", { exact: true }).press("Enter");
    assert.ok(await record.getByRole("link", { name: "Outline (GeoJSON)" }).isVisible());

    await page.goto(url + fire("alias"));
    await page.getByText("The fire you asked for is now part of this one.").waitFor();
    assert.ok(page.url().endsWith(dossierIds.large), "A merged fire opens at its new address");
    await page.goto(url + fire("olderLarge"));
    await part("observations").waitFor();
    assert.equal(await words(part("headline")), "Last seen 8 Jan 2025", "A fire of a past season shows its date");
    assert.equal(await words(part("headline-detail")), "Later pass details are unavailable. Check the map for newer heat.");
    assert.equal(await part("pictures").isVisible(), false, "An old fire without pictures has no empty section");
    await page.locator("[data-drawn]").waitFor();
    // One pass has nothing to step through.
    await go("sighting");
    assert.ok(await page.getByRole("button", { name: "Earlier sighting" }).isHidden());
    assert.deepEqual((await part("days").getByRole("row").allInnerTexts()).slice(0, 2).map(tidy),
      ["Day Here Nearby None Hotspots here", "7 Nov 1 – – 3"]);
    assert.ok(await page.getByRole("button", { name: "See the pass", exact: true }).isVisible());
    // Older records keep the combined outline in a file of its own, so the page draws twice.
    await page.route(`**/${dossierIds.tracked}/summary.json`, async route => {
      const json = await (await route.fetch()).json();
      delete json.dossier.overview;
      await route.fulfill({ json });
    });
    await go("tracked");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);
    assert.equal(await page.locator("[data-picture-side] canvas").count(), 1, "A second drawing never covers the newest");
    for (const id of [dossierIds.absent, "not-an-id"]) {
      await page.goto(url + "fires/?id=" + id);
      await page.getByText("No public fire page is available for this ID.").waitFor();
    }
    await done();
  }

  /** Each day opens to its passes, and a chosen pass draws its outline. All of it works from the keyboard. */
  async function days() {
    const { page, part, done } = await starter(fire("large"));
    const table = part("days").getByRole("table", { name: "Satellite passes by day" });
    const button = name => page.getByRole("button", { name, exact: true });
    const day = name => table.getByRole("button", { name, exact: true });
    const passes = async name => (await table.getByRole("group", { name: `Passes on ${name}` }).locator("> *").allInnerTexts()).map(tidy);
    await page.locator("[data-drawn] canvas").waitFor();
    assert.equal(await words(part("seen")), "First seen 7 Nov 2026, 13:53 · 18 hotspots in 4 passes");
    const rows = (await table.locator("tr:visible").allInnerTexts()).map(tidy);
    assert.deepEqual(rows, ["Day Here Nearby None Hotspots here", "7 Nov 1 – – 3", "8 Nov 1 – – 4", "9 Nov 1 – – 5", "10 Nov 1 0 0 6",
      "11 Nov 0 0 0 0", "12 Nov 0 0 0 0", "13 Nov 0 0 0 0", "14 Nov 0 0 1 0", "15 Nov 0 1 3 0"]);
    assert.match(await words(part("passes-note")), /^Nearby and None count only later passes\. Nearby heat may be a different fire\./);

    const chosen = part("chosen"), newest = await pixels(page);
    assert.equal(await chosen.isVisible(), false, "The map opens on the newest pass");
    assert.ok(await button("Later sighting").isDisabled());
    await day("7 Nov").press("Enter");
    assert.equal(await day("7 Nov").getAttribute("aria-expanded"), "true");
    assert.deepEqual(await passes("7 Nov"), ["13:53 NOAA-20 NOAA and NASA 3 hotspots"]);
    assert.equal(await words(chosen), "7 Nov, 13:53 NOAA-20 · 3 hotspots");
    assert.ok(await button("Earlier sighting").isDisabled());
    const first = await pixels(page);
    assert.notEqual(first, newest);
    await button("Later sighting").press("Enter");
    assert.equal(await words(chosen), "8 Nov, 13:53 NOAA-21 · 4 hotspots");
    assert.notEqual(await pixels(page), first);
    await button("Show all").press("Enter");
    assert.equal(await chosen.isVisible(), false);
    assert.equal(await pixels(page), newest);
    assert.equal(await button("Earlier sighting").evaluate(node => node === document.activeElement), true, "The keyboard keeps its place");
    await day("15 Nov").press("Enter");
    assert.deepEqual(await passes("15 Nov"), ["02:11 NOAA-21 NOAA and NASA No hotspot", "12:35 NOAA-21 NOAA and NASA Heat nearby",
      "13:09 NOAA-20 NOAA and NASA No hotspot", "13:58 NOAA-21 NOAA and NASA No hotspot"]);
    assert.equal(await pixels(page), newest, "A day without heat here leaves the map as it is");
    await button("See all 9 passes").press("Enter");
    assert.equal(await table.getByRole("group").count(), 9);
    await table.getByRole("button", { name: /^13:53 NOAA-20.*5 hotspots$/ }).press("Enter");
    assert.equal(await words(chosen), "9 Nov, 13:53 NOAA-20 · 5 hotspots");
    await axe(page, "passes of a fire", "[data-observations]");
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
    await rows.first().waitFor();
    assert.deepEqual((await rows.allInnerTexts()).map(tidy), ["Demo District · 14 Apr, 14:30 2 hotspots"]);
    assert.ok((await rows.first().getAttribute("href")).endsWith(dossierIds.tracked));
    assert.match(await words(list), /Their hotspots are not counted here\./);
    const key = part("picture-key");
    await key.getByText("Nearby, 14 Apr at 14:30").waitFor();
    assert.equal(await words(key), "Here, 10–13 Apr Nearby, 14 Apr at 14:30");
    assert.match(await words(part("seen")), /18 hotspots in 4 passes$/, "The other fire adds nothing to this one");
    await axe(page, "a fire with others nearby", "[data-observations]");
    const withOthers = await pixels(page);

    // The mark rolled away: no box, and nothing on the map.
    await page.unroute("**/hotspot-events.json");
    await page.route("**/hotspot-events.json", route => route.fulfill({ json: {} }));
    await go("large");
    await list.waitFor({ state: "hidden" });
    assert.equal(await words(key), "Here, 10–13 Apr");
    assert.notEqual(await pixels(page), withOthers);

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

  /** On a phone the answer, the days and the map follow each other. Long names and large text stay inside. */
  async function small() {
    for (const [width, size] of [[sizes.phone.width, "100%"], [320, "100%"], [320, "200%"]]) {
      const { page, part, go, done } = await starter(fire("sighting"), { viewport: { width, height: 700 }, colorScheme: "dark" });
      await recent(page, { coverage: beside, district_name: "Sri Potti Sriramulu Nellore and Tiruchirappalli" });
      await page.addInitScript(size => addEventListener("DOMContentLoaded", () => { document.documentElement.style.setProperty("font-size", size, "important"); }), size);
      await go("large");
      await part("nearby").getByRole("link").first().waitFor();
      await page.getByRole("button", { name: "See all 6 passes" }).press("Enter");
      await page.locator("main details").evaluateAll(rows => rows.forEach(row => { row.open = true; }));
      const { wide, tops } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth,
        tops: ["newest", "passes", "picture-side", "nearby", "land-section", "weather-section", "record"]
          .map(name => document.querySelector(`[data-${name}]`).getBoundingClientRect().top) }));
      assert.ok(wide <= width, `One fire reflows to ${wide}px at ${width}px and ${size}`);
      assert.deepEqual(tops, tops.toSorted((a, b) => a - b), `The order of the page at ${width}px`);
      await axe(page, `one fire at ${width}px, text ${size}`, "[data-observations]");
      // A chosen pass brings the map into view.
      await page.getByRole("button", { name: /^13:53 NOAA-20.*3 hotspots$/ }).press("Enter");
      await page.waitForFunction(() => { const { top, bottom } = document.querySelector("[data-chosen]").getBoundingClientRect(); return top >= 0 && bottom <= innerHeight; });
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
      await part("nearby").getByRole("link").first().waitFor();
      await page.waitForLoadState("networkidle");
      const moved = await page.evaluate(() => window.moved);
      assert.ok(moved < .05, `One fire moves ${moved.toFixed(3)} at ${viewport.width} px`);
      await done();
    }
  }

  const checks = { answer, days, headlines, nearby, small, still };
  await Promise.all(Object.entries(checks).map(([name, check]) => !only || only.includes(name) ? check() : undefined));
}
