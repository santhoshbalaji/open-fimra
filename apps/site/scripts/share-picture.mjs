import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const [review, logoDirectory] = process.argv.slice(2);
const logoRoot = logoDirectory ?? fileURLToPath(new URL("../../../docs/design-system/logo/", import.meta.url));
const media = fileURLToPath(new URL("../public/media/", import.meta.url));
const read = path => readFile(new URL(path, import.meta.url));
const svg = async name => "data:image/svg+xml;base64," + (await readFile(resolve(logoRoot, name))).toString("base64");
const [logo, mark, font, tokens] = await Promise.all([
  svg("lockup-dark.svg"), svg("mark-dark.svg"),
  read("../src/fonts/ibm-plex-sans-latin.woff2"), read("../src/look/tokens.css"),
]);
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
      position: relative; overflow: hidden; margin: 0; height: 630px;
      background: var(--primitive-palette-canvas); color: var(--primitive-palette-ink);
      font-family: var(--type-family);
    }
    .mark { position: absolute; width: 640px; height: 640px; inset: -5px -150px auto auto; }
    .content { position: relative; margin-inline-start: 72px; inline-size: 660px; padding-block-start: 62px; }
    header img { width: 300px; height: auto; display: block; }
    h1 { margin: 44px 0 20px; font-size: 104px; line-height: .96; letter-spacing: -.034em; font-weight: 650; }
    p { margin: 0; color: var(--primitive-palette-ink-secondary); }
    .line { font-size: 36px; line-height: 1.2; }
    footer { margin-block-start: 40px; font-size: 28px; line-height: 1.3; inline-size: 740px; white-space: nowrap; }
    footer strong { font-weight: 600; color: var(--primitive-palette-ink); }
  </style>
  <img class="mark" alt="" src="${mark}">
  <div class="content">
    <header><img alt="Open FIMRA" src="${logo}"></header>
    <main><h1>India forest<br>fire map</h1><p class="line">Possible fires seen by satellite,<br>in forest or tree cover</p></main>
    <footer><p><strong>fimra.cloud</strong> · Independent. Not a government service.</p></footer>
  </div>
  </html>`);
  await page.evaluate(async () => {
    await Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode())]);
    for (const node of document.querySelectorAll(".content img, h1, .line, footer")) {
      const box = node.getBoundingClientRect();
      if (box.bottom > 600 || node.scrollWidth > node.clientWidth) {
        throw new Error("The share picture's text does not fit");
      }
    }
  });
  const picture = await page.screenshot();
  assert.ok(picture.length < 300_000, "The share picture must be under 300 KB");
  if (review) {
    await mkdir(review, { recursive: true });
    await writeFile(resolve(review, "share.png"), picture);
    const scaled = await page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 300;
      canvas.height = Math.round(image.height / 4);
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL().split(",")[1];
    }, picture.toString("base64"));
    await writeFile(resolve(review, "share-300.png"), Buffer.from(scaled, "base64"));
  } else {
    assert.equal(logoDirectory, undefined, "Use a separate review folder for a proposed logo");
    await writeFile(resolve(media, "share.png"), picture);
    await copyFile(resolve(logoRoot, "app-192.png"), resolve(media, "organization-logo.png"));
  }
} finally {
  await browser.close();
}
