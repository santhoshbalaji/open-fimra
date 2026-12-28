import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { axe } from "./check-accessibility.mjs";
import { chromium } from "playwright";
import { buildPublication } from "./fire-map-fixture.mjs";
import { addressPublication, writeObject } from "./object-fixture.mjs";
import { serveDist } from "./serve-dist.mjs";

const temp = await mkdtemp(join(process.cwd(), "node_modules", ".fire-briefs-"));
const root = join(temp, "publication");
const dist = join(temp, "site");
const base = "/briefs-test/";
const previous = "2026-W15";
const current = "2026-W16";
const eventId = "IN-2026-" + "A".repeat(26);

async function fixture() {
  await buildPublication(root);
  await addressPublication(root);
  const json = async (name, value) => (await writeObject(root, name, JSON.stringify(value))).path;
  const largest_events = [{ id: eventId, last_observed_day: "2026-04-10", tree_cover_count: 20 }];
  const refs = [
    { period: "2026-W14", start: "2026-03-30", end_exclusive: "2026-04-06", season: null, covered_days: 7 },
    { period: "2025-W15", start: "2025-04-07", end_exclusive: "2025-04-14", season: 2024, covered_days: 7 },
  ];
  const india = { detections: 42, observed_days: 5, comparable: [18, 3], completed: [18, 3],
    references: { "2026-W14": [12, 2], "2025-W15": [16, 5] }, largest_events };
  const shard = await json(`${previous}-state-999.json`, { areas: {
    "state/999": { ...india, detections: 24 },
    "district/9999": { ...india, detections: 12, observed_days: 3 },
  } });
  const week = { start: "2026-04-06", end_exclusive: "2026-04-13", completed_end_exclusive: "2026-04-13",
    in_progress: false, completed_days: 7, covered_days: 7, references: refs,
    events_published: true, india, states: { "999": shard } };
  const periods = {
    [previous]: await json(`${previous}.json`, week),
    [current]: await json(`${current}.json`, { ...week, start: "2026-04-13", end_exclusive: "2026-04-20",
      completed_end_exclusive: "2026-04-14", in_progress: true, completed_days: 1, covered_days: 0,
      references: [], states: {} }),
    "season-2025": await json("season-2025.json", { ...week, start: "2025-11-01", end_exclusive: "2026-07-01",
      completed_end_exclusive: "2026-04-14", in_progress: true, completed_days: 164, covered_days: 21,
      references: [], states: {} }),
  };
  const repeated_detections = await json("repeated-detections.json", { schema_version: 1,
    seasons_used: [2023, 2024], minimum_seasons: 2, tree_cover_share_min_percent: 50,
    districts: [{ name: "Demo District", lgd_code: "9999", state_name: "Demo State", state_lgd_code: "999",
      seasons_with_detections: 2 }] });
  const briefIndex = await json("index.json", { schema_version: 1, archive_start_utc: "2023-10-01T00:00:00Z",
    comparison_satellites: ["NOAA-20", "NOAA-21"], current_week: current,
    latest_season: "season-2025", periods, repeated_detections });
  const pointer = JSON.parse(await readFile(join(root, "latest.json"), "utf8"));
  await writeFile(join(root, "latest.json"), JSON.stringify({ ...pointer, briefs: briefIndex }));
}

async function build(url, briefs, recurrence) {
  await rm(dist, { recursive: true, force: true });
  const build = spawn(process.execPath, ["node_modules/astro/astro.js", "build", "--outDir", dist], {
    env: { ...process.env, SITE_BASE: base, SITE_URL: url, PUBLIC_FIRE_MAP_DATA_URL: url + "published/",
      PUBLIC_FIRE_BRIEFS: briefs, PUBLIC_RECURRENCE: recurrence, PUBLIC_FIRE_DOSSIER: "1" },
    stdio: "inherit",
  });
  assert.equal((await once(build, "close"))[0], 0);
}

let site, browser;
try {
  await fixture();
  site = await serveDist({ directory: dist, base, published: () => root });
  const origin = new URL(site.url).origin + "/";
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });

  await build(origin, "0", "1");
  assert.equal((await page.request.get(site.url + "briefs/")).status(), 404);
  assert.doesNotMatch(await (await page.request.get(site.url + "methods/")).text(), /id="fire-briefs"/);

  await build(origin, "1", "0");
  assert.equal((await page.request.get(site.url + "briefs/repeated-detections/")).status(), 404);
  assert.equal((await page.goto(site.url + "briefs/")).status(), 200);
  await page.getByRole("heading", { name: "Completed weeks" }).waitFor();
  assert.equal(await page.getByRole("link", { name: /Areas with repeated fire/ }).count(), 0);

  await build(origin, "1", "1");
  // The HTTP fixture server caches files by path. Use a fresh instance for
  // the same static paths after changing the build flags.
  const fresh = await serveDist({ directory: dist, base, published: () => root });
  try {
    await page.goto(fresh.url + "methods/#fire-briefs");
    await page.locator("#fire-briefs[open]").waitFor();
    await page.goto(fresh.url + "methods/#repeated-detections");
    await page.locator("#repeated-detections[open]").waitFor();
    const url = fresh.url + "briefs/";
    await page.goto(url);
    await page.getByRole("link", { name: "Areas with repeated fire detections in past seasons" }).click();
    await page.getByRole("cell", { name: "9999", exact: true }).waitFor();
    assert.equal(await page.getByText("The ranking uses 2 completed seasons (2023–2024, 2024–2025).").count(), 1);
    assert.match(await page.getByRole("link", { name: /View repeated detections/ }).getAttribute("href"), /metric=repeated_seasons/);

    await page.goto(url + `${previous}/`);
    await page.getByRole("heading", { name: `India · Week ${previous}` }).waitFor();
    assert.equal(await page.getByText("Earlier fire seasons in this comparison are 2024–2025.").count(), 1);
    assert.equal(await page.getByRole("row", { name: /^Change/ }).getByRole("cell", { name: "+6" }).count(), 1);
    assert.equal(await page.getByRole("link", { name: eventId }).getAttribute("href"), base + "fires/?id=" + eventId);

    await page.getByRole("link", { name: "Demo State", exact: true }).click();
    assert.match(page.url(), /\/briefs\/places\/demo-state-999\/\?period=2026-W15$/);
    await page.getByRole("link", { name: "Demo District", exact: true }).click();
    assert.match(page.url(), /\/demo-state-999\/demo-district-9999\/\?period=2026-W15$/);
    await page.getByRole("heading", { name: "Demo District (LGD 9999) · Week 2026-W15" }).waitFor();
    assert.equal(await page.getByText("12", { exact: true }).first().innerText(), "12");

    await page.setViewportSize({ width: 794, height: 1123 });
    await page.emulateMedia({ media: "print" });
    assert.equal(await page.locator("body > header").isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "View brief" }).isVisible(), false);
    assert.equal(await page.getByRole("heading", { name: "Archive coverage" }).isVisible(), true);
    assert.equal(await page.getByRole("table").first().isVisible(), true);
    assert.equal(await page.getByRole("table").first().evaluate(node => getComputedStyle(node.parentElement).overflowX), "visible");
    assert.equal(await page.locator(".briefs").evaluate(node => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await page.locator(".briefs").evaluate(node => getComputedStyle(node).color), "rgb(0, 0, 0)");
    const pdf = await page.pdf({ format: "A4", preferCSSPageSize: true });
    assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
    await page.emulateMedia({ media: "screen" });

    await page.getByLabel("Period").selectOption("season-2025");
    await page.getByRole("button", { name: "View brief" }).click();
    await page.getByRole("heading", { name: /Demo District .*Season to date/ }).waitFor();
    assert.equal(await page.getByText("No earlier fire seasons meet the archive coverage rule for this period.").count(), 1);
    await page.goto(url + "current/");
    await page.getByRole("heading", { name: "India · This week so far" }).waitFor();
    assert.match(await page.locator("[data-brief-content]").innerText(), /in-progress IST day/);
    for (const colorScheme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme });
      try {
        const specimen = await context.newPage();
        for (const path of ["", "current/", "season/", `${previous}/`, "repeated-detections/",
          `places/demo-state-999/?period=${previous}`, `places/demo-state-999/demo-district-9999/?period=${previous}`]) {
          assert.equal((await specimen.goto(url + path)).status(), 200);
          await specimen.locator("[data-brief-content] > *").first().waitFor();
          const notice = specimen.locator("[data-public-notice]");
          assert.match(await notice.innerText(), /Not an official government service\./);
          assert.equal(await notice.getByRole("link", { name: "112", exact: true }).getAttribute("href"), "tel:112");
          await specimen.evaluate(() => document.fonts.ready);
          await axe(specimen, `Briefs ${path || "index"} 390 ${colorScheme}`);
        }
      } finally {
        await context.close();
      }
    }
    console.log("Briefs passed flag, period, regional, event-link and print checks");
  } finally {
    await new Promise(resolve => fresh.server.close(resolve));
  }
} finally {
  await browser?.close();
  if (site) await new Promise(resolve => site.server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
