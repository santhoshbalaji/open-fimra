import assert from "node:assert/strict";
import { dossierIds } from "./dossier-fixture.mjs";
import { fixtureTime } from "./fire-map-fixture.mjs";
import { dotPicture } from "./month-fixture.mjs";

const ready = "[data-stage][data-ready]";
const canvas = "[data-canvas] canvas";
const settle = async page => {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
};
const patch = page => page.locator(canvas).screenshot({ style: "[data-stage] > :not([data-canvas]) { visibility: hidden !important; }" });

export async function checkSeasonAndHome(browser, url, sizes) {
  for (const viewport of [sizes.desktop, sizes.phone, { width: 320, height: 700 }]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    try {
      await page.clock.setFixedTime(fixtureTime);
      const cases = [
        ["", "Show all of India", "India"],
        ["#place=999", "Show all of Demo State", "Demo State"],
        ["#place=999-9999", "Show all of Demo District", "Demo District"],
        ["?fire=" + dossierIds.large, "Show the whole fire", "Possible fire in Example"],
      ];
      for (const [path, label, name] of cases) {
        await page.goto(url + path);
        await page.locator(ready).waitFor();
        await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
        if (path.startsWith("?fire")) await page.locator("[data-fire-board] [data-headline]").waitFor();
        else await page.locator("[data-summary]").waitFor();
        const home = page.getByRole("button", { name: label, exact: true });
        assert.equal(await home.getAttribute("title"), label);
        if (viewport.width < 960) {
          const group = await page.getByRole("group", { name: "Zoom", exact: true }).boundingBox();
          const map = await page.locator(canvas).boundingBox();
          const near = await page.getByRole("button", { name: "Near me", exact: true }).boundingBox();
          assert.ok(group.y + group.height <= map.y + map.height && near.x + near.width < group.x);
        }
        if (viewport.width === 320) continue;
        await settle(page);
        const fitted = await patch(page);
        const chosen = new URL(page.url());
        await page.getByRole("button", { name: "Zoom out", exact: true }).click();
        await settle(page);
        assert.ok(!(await patch(page)).equals(fitted), "Zoom moves away from the fitted view");
        await home.click();
        await settle(page);
        assert.equal(new URL(page.url()).hash, chosen.hash);
        assert.equal(new URL(page.url()).searchParams.get("fire"), chosen.searchParams.get("fire"));
        assert.ok((await patch(page)).equals(fitted), `Home fits ${name} at ${viewport.width}px`);
      }
    } finally { await page.close(); }
  }

  const page = await browser.newPage({ viewport: sizes.phone, reducedMotion: "reduce" });
  try {
    await page.clock.setFixedTime(fixtureTime);
    const requests = [];
    page.on("request", request => requests.push(new URL(request.url()).pathname));
    await page.goto(url);
    await page.locator("[data-summary]").waitFor();
    await settle(page);
    assert.ok(!requests.some(path => /-(?:month\.json|dots\.png|points\.json)$/.test(path)));
    await page.getByRole("button", { name: "Season", exact: true }).click();
    await page.locator("[data-legend]").getByText("Heat since 1 Nov").waitFor();
    await page.locator("[data-legend]").getByText("Dots can overlap").waitFor();
    await settle(page);
    assert.equal(new Set(requests.filter(path => path.endsWith("-dots.png"))).size, 3);
    assert.ok(!requests.some(path => path.endsWith("-points.json")), "At country scale the season uses pictures");

    await page.goto(url + "?window=season#place=999");
    await page.getByRole("heading", { level: 1, name: "Demo State" }).waitFor();
    await page.locator("[data-legend]").getByText("Heat since 1 Nov").waitFor();
    await page.goto(url + "?window=season&view=78.41,22.45,8.2");
    await page.locator(ready).waitFor();
    await settle(page);
    await page.locator(canvas).click();
    await page.getByRole("heading", { level: 1, name: "Heat near this point" }).waitFor();
    await page.getByRole("heading", { name: /^\d+ hotspots here$/ }).waitFor();
    assert.ok(new Set(requests.filter(path => path.endsWith("-points.json"))).size >= 3);

    await page.route("**/published/latest.json", async route => {
      const response = await route.fetch(), json = await response.json();
      delete json.months;
      await route.fulfill({ response, json });
    });
    await page.evaluate(() => localStorage.clear());
    await page.goto(url + "?window=season");
    await page.locator("[data-legend]").getByText("The hotspot map for this season is unavailable.").waitFor();
    await page.locator("[data-count]:visible").waitFor();
  } finally { await page.close(); }
}

export async function checkSafariMap(browser, url) {
  const page = await browser.newPage({ viewport: { width: 960, height: 720 }, reducedMotion: "reduce" });
  try {
    await page.clock.setFixedTime(fixtureTime);
    await page.addInitScript(() => {
      const handOver = window.createImageBitmap;
      window.tileSamples = { dots: [], focus: [] };
      window.createImageBitmap = async (source, ...options) => {
        const bitmap = await handOver(source, ...options);
        if (!(source instanceof OffscreenCanvas) || ![256, 1024].includes(bitmap.width)) return bitmap;
        const { width, height } = bitmap;
        const heat = getComputedStyle(document.documentElement).getPropertyValue("--look-past").trim();
        if (width === 1024 && source.getContext("2d").fillStyle !== heat) return bitmap;
        const context = new OffscreenCanvas(width, height).getContext("2d");
        context.drawImage(bitmap, 0, 0);
        const data = context.getImageData(0, 0, width, height).data;
        let painted = 0, maxAlpha = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]) painted++;
          if (data[i] > maxAlpha) maxAlpha = data[i];
        }
        if (painted) window.tileSamples[width === 1024 ? "dots" : "focus"].push({ painted, maxAlpha });
        return bitmap;
      };
    });
    await page.route("**/*-dots.png", route => route.fulfill({
      contentType: "image/png", body: dotPicture([{ lon: 78.4, lat: 22.45 }], 1),
    }));
    await page.goto(url + "?window=2026-03&view=78.4,22.45,5.6");
    await page.locator(ready).waitFor();
    await settle(page);
    await page.waitForFunction(() => window.tileSamples.dots.length);
    const dots = await page.evaluate(() => window.tileSamples.dots);
    assert.ok(dots.every(tile => tile.painted < 100), `WebKit draws the bright hotspot without adding dots for the dark background: ${JSON.stringify(dots.slice(0, 8))}`);

    await page.goto(url + "?window=2026-03#place=999");
    await page.locator(ready).waitFor();
    await page.getByRole("heading", { level: 1, name: "Demo State" }).waitFor();
    await settle(page);
    await page.waitForFunction(() => window.tileSamples.focus.length);
    const focus = await page.evaluate(() => window.tileSamples.focus);
    assert.ok(focus.every(tile => tile.maxAlpha === 150), "WebKit hands off the translucent layer outside the selected state");
    assert.ok(focus.some(tile => tile.painted < 256 ** 2), "The selected state and uncovered land stay clear in the focus tile");
  } finally { await page.close(); }
}
