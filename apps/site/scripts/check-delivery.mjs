import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";

const pages = [
  ["/", "[data-home-kpis] [data-kpi-trend]:not([data-empty])", 10, 250_000],
  ["/map/", "[data-map-tools]:not([hidden])", 5, 650_000],
  // The directory also loads the district index for its inline place filter.
  ["/places/", "[data-directory-results] tbody tr", 4, 250_000],
  ["/fires/?id=" + dossierIds.large, ".dossier-weather .dossier-facts", 4, 220_000],
];

export async function checkDelivery(browser, url, dataUrl, { assertBudget = true } = {}) {
  for (const [path, marker, maxRequests, maxBytes] of pages) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: "light",
      reducedMotion: "reduce" });
    const requests = [];
    const finished = [];
    const isData = request => request.url().startsWith(dataUrl);
    const pathname = request => new URL(request.url()).pathname;
    page.on("request", request => requests.push(request));
    page.on("requestfinished", request => finished.push(request.sizes().then(size => ({ request, size }))));
    try {
      await page.clock.setFixedTime(fixtureTime);
      const image = path === "/map/" ? page.waitForResponse(response => response.url().endsWith("/etopo-light.webp"))
        .catch(() => null) : null;
      const response = await page.goto(new URL(path, url).href, { waitUntil: "commit" });
      assert.equal(response?.status(), 200);
      await page.locator(marker).first().waitFor();
      if (path === "/map/") {
        await page.locator("button[data-hotspot]").first().waitFor({ state: "attached" });
        assert.ok((await image)?.ok(), "The overview relief loaded");
      }
      const critical = requests.filter(isData).length;
      await page.waitForLoadState("networkidle");
      const published = requests.filter(isData);
      const transfers = await Promise.all(finished);
      const dataBytes = transfers.filter(({ request }) => isData(request))
        .reduce((total, { size }) => total + size.responseBodySize, 0);
      const bytes = transfers.reduce((total, { size }) => total + size.responseHeadersSize + size.responseBodySize, 0);
      const route = path.split("?")[0];
      console.log(`${route} delivery: ${critical} early data requests, ${published.length} total, ${dataBytes} data bytes, ${bytes} total bytes`);
      if (!assertBudget) continue;
      const groundReports = route === "/fires/"
        ? published.filter(request => pathname(request).endsWith("-ground-reports.json")) : [];
      assert.ok(groundReports.length <= 1, "A dossier can fetch one ground report object");
      assert.ok(critical && published.length - groundReports.length <= maxRequests,
        `${route} exceeds ${maxRequests} base data requests`);
      assert.ok(bytes > 0 && bytes <= maxBytes, `${route} exceeds ${maxBytes} response bytes`);
      const startsBeforeFinish = (early, later) => {
        const { startTime, responseEnd } = later.timing();
        return responseEnd >= 0 && early.timing().startTime < startTime + responseEnd;
      };
      if (route === "/map/") {
        const matching = pattern => requests.filter(request => pattern.test(pathname(request)));
        const [module] = matching(/\/maplibre-gl\..*\.js$/);
        const [pointer] = matching(/\/published\/latest\.json$/);
        const [physical] = matching(/\/physical\.json$/);
        const [relief] = matching(/\/etopo-light\.webp$/);
        assert.equal(matching(/\/physical\.json$/).length, 1, "Reuse the preloaded physical basemap");
        assert.equal(matching(/\/etopo-light\.webp$/).length, 1, "Reuse the preloaded relief image");
        assert.ok(module && pointer && physical && relief, "The map loads the early module, pointer and basemap");
        assert.ok([pointer, physical, relief].every(request => startsBeforeFinish(request, module)),
          "The pointer and basemap start alongside MapLibre");
      }
      if (route === "/fires/") {
        const summary = published.find(request => pathname(request).endsWith("/summary.json"));
        const weather = published.find(request => pathname(request).endsWith("/weather.json"));
        assert.ok(weather && summary && startsBeforeFinish(weather, summary), "Weather starts alongside the summary");
      }
    } finally {
      await page.close();
    }
  }
}
