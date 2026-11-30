import { mkdir } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const site = fileURLToPath(new URL("../../", import.meta.url));
const cache = join(site, ".art-cache");
const prefix = "https://render.fimra.test";
const jobs = [
  { name: "hero", width: 1440, height: 810, hero: true },
  { name: "hero-compact", width: 960, height: 960, hero: true, compact: true },
  { name: "pass-approach", width: 960, height: 640, progress: 0.17 },
  { name: "pass-scan", width: 960, height: 640, progress: 0.40 },
  { name: "pass-hotspot", width: 960, height: 640, progress: 0.78 },
  ...[1, 2, 3].map(step => ({ name: `terrain-${step}`, width: 1440, height: 960, step })),
];
const roots = {
  "/scripts/": "scripts",
  "/src/": "src",
  "/three/": "node_modules/three/build",
  "/media/": "public/media/illustration",
  "/cache/": ".art-cache",
};
const types = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".webp": "image/webp", ".png": "image/png",
};
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1, reducedMotion: "reduce" });
  await page.route("**/*", async route => {
    const { origin, pathname } = new URL(route.request().url());
    const root = Object.keys(roots).find(key => pathname.startsWith(key));
    if (origin !== prefix || !root) return route.abort();
    const file = join(site, roots[root], pathname.slice(root.length));
    await route.fulfill({ path: file, contentType: types[extname(file)] });
  });
  for (const job of jobs.filter(job => !process.argv.includes("--hero-only") || job.hero)) {
    await page.setViewportSize({ width: job.width, height: job.height });
    for (const theme of ["light", "dark"]) {
      const filename = join(cache, "renders", `${job.name}-${theme}.png`);
      await mkdir(dirname(filename), { recursive: true });
      await page.goto(`${prefix}/scripts/art/render.html`);
      await page.evaluate(async options => { await window.renderStill(options); }, { ...job, theme });
      await page.screenshot({ path: filename });
      console.log(`Rendered ${job.name} · ${theme}`);
    }
  }
} finally {
  await browser.close();
}
