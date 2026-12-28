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
    .mark {
      position: absolute; width: 620px; height: 620px; inset: 6px -180px auto auto;
      opacity: .55; mask-image: linear-gradient(to right, transparent, black 54%);
    }
    .content { position: relative; margin-left: 304px; width: 590px; padding-top: 43px; }
    header img { width: 306px; height: auto; display: block; }
    h1 { margin: 34px 0 14px; font-size: 98px; line-height: .94; letter-spacing: -.034em; font-weight: 650; }
    p { margin: 0; color: var(--primitive-palette-ink-secondary); }
    .line { font-size: 37px; line-height: 1.16; }
    footer { margin-top: 30px; font-size: 32px; line-height: 1.18; }
    footer p { white-space: nowrap; }
    footer strong { font-weight: 600; color: var(--primitive-palette-ink); }
  </style>
  <img class="mark" alt="" src="${mark}">
  <div class="content">
    <header><img alt="Open FIMRA" src="${logo}"></header>
    <main><h1>India forest<br>fire map</h1><p class="line">Possible fires seen by satellite,<br>in forest or tree cover</p></main>
    <footer><strong>fimra.cloud</strong><p>Independent. Not a government service.</p></footer>
  </div>
  </html>`);
  await page.evaluate(async () => {
    await Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode())]);
    for (const node of document.querySelectorAll(".content img, h1, .line, footer")) {
      const box = node.getBoundingClientRect();
      if (box.left < 285 || box.right > 915 || box.bottom > 614 || node.scrollWidth > node.clientWidth) {
        throw new Error("Share card text exceeds the centre crop");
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
