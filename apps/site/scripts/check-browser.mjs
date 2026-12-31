import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { axe } from "./check-accessibility.mjs";
import { checkLive, checkNearbySite, checkPublicPages, checkSeasonMap, checkSlowSite } from "./check-live.mjs";

const parts = {
  pages: checkPublicPages,
  map: async options => {
    await checkLive({ ...options, group: "map" });
    await checkSeasonMap(options);
    await checkNearbySite(options);
  },
  numbers: options => checkLive({ ...options, group: "numbers" }),
  fires: options => checkLive({ ...options, group: "fires" }),
  slow: checkSlowSite,
};
const only = process.env.SITE_PART;
assert.ok(!only || Object.hasOwn(parts, only), `SITE_PART must be one of: ${Object.keys(parts).join(", ")}`);
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
try {
  for (const part of only ? [only] : Object.keys(parts)) {
    const start = performance.now();
    await parts[part]({ browser, webkit, axe, sizes });
    console.log(`${part}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  }
} finally {
  await browser.close();
}
