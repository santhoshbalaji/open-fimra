import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";

export async function checkAddresses({ open, url }) {
  const fire = dossierIds.large;
  const state = "demo-state-999";
  const district = state + "/demo-district-9999";
  const map = "[data-stage][data-ready]";
  const firePanel = "[data-fire-board] [data-headline]";
  const place = "[data-place-board] [data-observations]";
  const rows = [
    ["map/", "", map],
    ["map/?view=75.5000,29.5000,6.80", "?view=75.5000,29.5000,6.80", map],
    ["map/?window=7d#place=999", "?window=7d#place=999", "[data-place-view]:visible"],
    ["#place=999-9999", "#place=999-9999", "[data-place-view]:visible"],
    ["large-fires/", "?large=1&window=season", "[data-large-count]"],
    [`large-fires/?window=7d&fire=${fire}`, `?window=7d&fire=${fire}&large=1`, firePanel],
    [`large-fires/?season=2024&state=999&district=9999&fire=${dossierIds.olderLarge}`,
      `?season=2024&state=999&district=9999&fire=${dossierIds.olderLarge}&large=1&window=season`, firePanel],
    [`fires/?id=${fire}`, `?fire=${fire}`, firePanel],
    [`fires/?id=${dossierIds.olderLarge}&month=2026-03&state=999`,
      `?state=999&fire=${dossierIds.olderLarge}&window=2026-03`, firePanel],
    ["fires/#season", "fires/#season", "[data-fire-list]"],
    [`places/?place=${state}`, `places/?place=${state}`, place, "Demo State"],
    [`places/?districts=${state}`, `places/?districts=${state}`, place, "Demo State"],
    ["places/?state=Demo%20State", "places/?state=Demo%20State", place, "Demo State"],
    ["places/#place=999-9999", `places/?place=${encodeURIComponent(district)}`, place, "Demo District"],
    [`places/${state}/`, `places/${state}/`, place, "Demo State"],
    [`places/${district}/`, `places/${district}/`, place, "Demo District"],
    ["season/#numbers", "season/#numbers", "#numbers"],
    ...["pass", "limits", "pipeline", "weekly", "fire-feed-methods", "footprints", "tree-cover", "glossary", "detection-recurrence",
      "fire-events", "satellite-pictures", "fire-weather-outlook", "download", "credits"].map(id =>
      [`methods/#${id}`, `methods/#${id}`, ["pipeline", "weekly"].includes(id) ? "h1" : `#${id}`]),
    ...["agency/", "agency/deploy/", "agency/integrate/", "data/"].map(path => [path, path, "h1"]),
  ];
  const { page, close } = await open("fires/#season", {}, "[data-fire-list]");
  try {
    const fallback = await page.request.get(url + "404.html");
    await page.route(url + "fires/" + fire + "/", route => route.fulfill({ response: fallback, status: 404 }));
    const formerFirePath = [`fires/${fire}/`, `?fire=${fire}`, firePanel];
    for (const [path, target, marker, heading] of [...rows, formerFirePath]) {
      await page.goto(url + path);
      const expected = new URL(target, url);
      await page.waitForURL(address => address.pathname === expected.pathname &&
        [...expected.searchParams].every(([key, value]) => address.searchParams.get(key) === value) &&
        (!expected.hash || address.hash === expected.hash));
      await page.locator(marker).filter({ visible: true }).first().waitFor();
      if (heading) await page.getByRole("heading", { name: heading, exact: true, level: 1 }).waitFor();
      if (heading && (expected.searchParams.has("place") || expected.searchParams.has("districts") || expected.searchParams.has("state"))) {
        assert.equal(await page.locator('meta[name="robots"]').getAttribute("content"), "noindex");
        assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"),
          url + `places/${heading === "Demo District" ? district : state}/`);
      }
      if (marker === firePanel) {
        const query = new URL(page.url()).searchParams;
        assert.ok(!query.has("id") && !query.has("month"), path);
      }
    }
    for (const path of ["data/live-map.svg", "data/season-map.svg"]) {
      const response = await page.request.get(url + path);
      assert.equal(response.status(), 200, path);
      assert.ok(await page.evaluate(source => {
        const document = new DOMParser().parseFromString(source, "image/svg+xml");
        return document.documentElement.localName === "svg" && !document.querySelector("parsererror");
      }, await response.text()), path);
    }
    assert.equal((await page.request.get(url + "briefs/")).status(), 404, "Briefs are off without the flag");
  } finally {
    await close();
  }
}
