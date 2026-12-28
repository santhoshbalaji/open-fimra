import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const read = path => readFile(new URL(path, import.meta.url));
const logo = await read("../../../docs/design-system/logo/lockup-dark.svg");
const font = await read("../src/fonts/ibm-plex-sans-latin.woff2");
const tokens = await read("../src/look/tokens.css");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html>
  <html lang="en-IN" data-look data-theme="dark">
  <meta charset="utf-8">
  <style>
    ${tokens}
    @font-face {
      font-family: "IBM Plex Sans Variable";
      src: url(data:font/woff2;base64,${font.toString("base64")}) format("woff2");
      font-weight: 100 700;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 70px 78px; height: 630px;
      background: var(--primitive-palette-canvas); color: var(--primitive-palette-ink);
      font-family: var(--type-family);
    }
    header { padding-bottom: 31px; border-bottom: 2px solid var(--primitive-palette-line-subtle); }
    header img { width: 290px; height: 56px; object-fit: contain; object-position: left center; display: block; }
    h1 { margin: 42px 0 20px; font-size: 90px; line-height: .99; letter-spacing: -.03em; font-weight: 600; }
    p { margin: 0; font-size: 29px; color: var(--primitive-palette-ink-secondary); }
    .marks { display: flex; gap: 26px; align-items: center; position: absolute; bottom: 79px; right: 81px; }
    .marks span { display: block; width: 22px; height: 22px; border-radius: 50%; background: var(--look-fire); }
    .marks span:nth-child(2) { background: var(--look-fire-days); }
    .marks span:nth-child(3) { background: var(--look-fire-week); }
  </style>
  <header><img alt="Open FIMRA" src="data:image/svg+xml;base64,${logo.toString("base64")}"></header>
  <main><h1>India’s satellite<br>fire map</h1><p>Possible fires in forest or tree cover</p></main>
  <div class="marks" aria-hidden="true"><span></span><span></span><span></span></div>
  </html>`);
  await page.evaluate(() => document.fonts.ready);
  const picture = await page.screenshot();
  assert.ok(picture.length < 300_000, "The share picture must be under 300 KB");
  await writeFile(new URL("../public/media/share.png", import.meta.url), picture);
} finally {
  await browser.close();
}
