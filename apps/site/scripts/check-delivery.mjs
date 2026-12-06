import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

const pages = [
  ["/", "[data-india-kpis] .kpi-number", 10, 250_000],
  ["/map/", "[data-map-tools]:not([hidden])", 5, 650_000],
  ["/places/", "[data-place-content] tbody tr", 2, 250_000],
  ["/fires/?id=" + dossierIds.large, ".dossier-weather .dossier-facts", 4, 220_000],
];

export async function checkDelivery(browser, url, dataUrl, { assertBudget = true } = {}) {
  for (const [path, marker, maxRequests, maxBytes] of pages) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: "light",
      reducedMotion: "reduce" });
    const sizes = [];
    page.on("requestfinished", request => sizes.push(request.sizes()));
    try {
      await page.clock.setFixedTime(fixtureTime);
      const response = await page.goto(new URL(path, url).href, { waitUntil: "commit" });
      assert.equal(response?.status(), 200);
      await page.locator(marker).first().waitFor();
      if (path === "/map/") {
        await page.locator("button[data-hotspot]").first().waitFor({ state: "attached" });
        await page.waitForFunction(() => performance.getEntriesByType("resource")
          .some(entry => entry.name.endsWith("/etopo-light.webp")));
      }
      const paint = await page.evaluate(() => performance.now());
      await page.waitForLoadState("networkidle");
      const transfers = await page.evaluate(({ dataUrl, paint }) => performance.getEntriesByType("resource")
        .map(({ name, startTime, responseEnd, encodedBodySize }) => ({
          path: new URL(name).pathname,
          data: name.startsWith(dataUrl), startTime, responseEnd, encodedBodySize,
          beforePaint: startTime < paint,
        })), { dataUrl, paint });
      const published = transfers.filter(entry => entry.data);
      const critical = published.filter(entry => entry.beforePaint);
      const dataBytes = published.reduce((total, entry) => total + entry.encodedBodySize, 0);
      const bytes = (await Promise.all(sizes)).reduce((total, size) => total + size.responseHeadersSize + size.responseBodySize, 0);
      const route = path.split("?")[0];
      console.log(`${route} delivery: ${critical.length} early data requests, ${published.length} total, ${dataBytes} data bytes, ${bytes} total bytes`);
      if (!assertBudget) continue;
      assert.ok(critical.length && published.length <= maxRequests, `${route} exceeds ${maxRequests} data requests`);
      assert.ok(bytes > 0 && bytes <= maxBytes, `${route} exceeds ${maxBytes} response bytes`);
      if (route === "/map/") {
        const matching = pattern => transfers.filter(entry => pattern.test(entry.path));
        const [module] = matching(/\/maplibre-gl\..*\.js$/);
        const [pointer] = matching(/\/published\/latest\.json$/);
        const [physical] = matching(/\/physical\.json$/);
        const [image] = matching(/\/etopo-light\.webp$/);
        assert.equal(matching(/\/physical\.json$/).length, 1, "Reuse the preloaded physical basemap");
        assert.equal(matching(/\/etopo-light\.webp$/).length, 1, "Reuse the preloaded relief image");
        assert.ok(module && pointer && physical && image, "The map loads the early module, pointer and basemap");
        assert.ok(pointer.startTime < module.responseEnd && physical.startTime < module.responseEnd &&
          image.startTime < module.responseEnd, "The pointer and basemap start alongside MapLibre");
      }
      if (route === "/fires/") {
        const summary = published.find(entry => entry.path.endsWith("/summary.json"));
        const weather = published.find(entry => entry.path.endsWith("/weather.json"));
        assert.ok(weather && summary && weather.startTime < summary.responseEnd, "Weather starts alongside the summary");
      }
    } finally {
      await page.close();
    }
  }
}
