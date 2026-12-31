import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fixtureTime } from "./fire-map-fixture.mjs";

const state = "places/demo-state-999/";
const district = state + "demo-district-9999/";
const low = "places/synthetic-territory-9002/still-district-98/";
const boundary = "places/synthetic-territory-9002/shoreline-district-449/";
const moved = ["map/", "large-fires/"];
const facts = [
  [state, ["25", "412", "11, against 17 on the same days last season."]],
  [district, ["19", "193", "11, against 17 on the same days last season."]],
  ["places/", ["1,023", "25"]],
  ["season/", ["6,400", "6,400", "35% fewer hotspots"]],
];

export function checkRobots(robots, url) {
  const path = new URL("fire-panel/", url).pathname;
  assert.ok(robots.split("\n").includes(`Disallow: ${path}`));
}

export async function checkSearch(browser, url, dist) {
  const page = await browser.newPage({ javaScriptEnabled: false });
  try {
    const files = await readdir(dist, { recursive: true });
    const documents = files.filter(path => path.endsWith(".html"));
    const pages = await Promise.all(documents.map(async path => ({
      path: path.replace(/index\.html$/, ""),
      html: await readFile(join(dist, path), "utf8"),
    })));
    const parsed = await page.evaluate(pages => pages.map(({ path, html }) => {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const scopes = root => [root, ...[...root.querySelectorAll("template")].flatMap(template => scopes(template.content))];
      const markup = scopes(doc.body);
      const missingLinks = markup.flatMap(root => [...root.querySelectorAll("a")]
        .filter(link => !link.getAttribute("href")?.trim()).map(link => link.outerHTML));
      const badSnippetTags = markup.flatMap(root => [...root.querySelectorAll("[data-nosnippet]:not(div, span, section)")]
        .map(node => node.outerHTML));
      const snippetIssues = [];
      if (!path || /^(places|fires|fire-panel|season)\//.test(path)) {
        for (const root of markup) {
          const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.parentElement?.closest("style, script")) continue;
            const words = node.textContent.trim();
            const suppressed = Boolean(node.parentElement?.closest("[data-nosnippet]"));
            if (/^(Loading\b|Couldn’t (?:load|check)\b|The map could not start|Part of the map could not load|This copy of the site has no published hotspots|Official pre-fire alerts via NDMA are unavailable|We could not find this place|There is no page for this fire ID|Try again$|Retry$)/.test(words) && !suppressed) snippetIssues.push(words);
            if (/Possible fires, not confirmed|independent/i.test(words) && suppressed) snippetIssues.push(words);
          }
        }
      }
      const content = selector => doc.querySelector(selector)?.getAttribute("content");
      const description = content('meta[name="description"]');
      const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute("href");
      const share = ["og:type", "og:site_name", "og:locale", "og:title", "og:description", "og:url", "og:image",
        "og:image:width", "og:image:height", "og:image:alt"].map(key => content(`meta[property="${key}"]`));
      const twitter = ["card", "title", "description", "image", "image:alt"].map(key => content(`meta[name="twitter:${key}"]`));
      const schemas = [...doc.querySelectorAll('script[type="application/ld+json"]')].map(node => JSON.parse(node.textContent));
      const cutoff = doc.querySelector("[data-cutoff] time")?.dateTime || undefined;
      const robots = [...doc.querySelectorAll('meta[name="robots"]')].map(node => node.content);
      const noindex = robots.some(value => /\bnoindex\b/i.test(value));
      const headings = [...doc.querySelectorAll("h1")].map(node => node.textContent.trim());
      const refresh = doc.querySelector('noscript meta[http-equiv="refresh"]')?.content;
      return { path, title: doc.title, description, canonical, noindex, share, twitter, schemas, cutoff,
        headings, missingLinks, badSnippetTags, snippetIssues, refresh, robots };
    }), pages);
    for (const entry of parsed) {
      assert.deepEqual(entry.missingLinks, [], `${entry.path} anchors without a destination`);
      assert.deepEqual(entry.badSnippetTags, [], `${entry.path} invalid data-nosnippet elements`);
      assert.deepEqual(entry.snippetIssues, [], `${entry.path} snippet text`);
      if (entry.path.startsWith("fire-panel/")) assert.deepEqual(entry.robots, [], "The fragment is inserted into the map");
    }
    const metadata = parsed.filter(entry => !entry.path.startsWith("fire-panel/"))
      .map(entry => ({ ...entry, url: new URL(entry.path, url).href }));
    const xml = await (await page.request.get(url + "sitemap.xml")).text();
    const listed = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      if (doc.querySelector("parsererror")) throw new Error("Invalid sitemap");
      return [...doc.querySelectorAll("url")].map(node => [node.querySelector("loc").textContent, node.querySelector("lastmod")?.textContent]);
    }, xml);
    const sitemap = new Map(listed);
    assert.equal(sitemap.size, listed.length, "No duplicate sitemap addresses");
    const robots = await (await page.request.get(url + "robots.txt")).text();
    checkRobots(robots, url);
    assert.ok(robots.includes(`Sitemap: ${url}sitemap.xml\n`));
    const workflow = await readFile(new URL("../../../.github/workflows/site-pages.yml", import.meta.url), "utf8");
    assert.deepEqual([...workflow.matchAll(/^\s*- cron: '([^']+)'/gm)].map(([, cron]) => cron), ["41 5,11,17,23 * * *"]);
    const titles = new Set(), descriptions = new Set(), canonicalUrls = new Set();
    for (const entry of metadata) {
      assert.ok(entry.title && entry.description && entry.canonical, entry.url);
      assert.ok(entry.share.every(Boolean) && entry.twitter.every(Boolean), entry.url);
      assert.deepEqual(entry.share.slice(3, 7), [entry.title, entry.description, entry.canonical, url + "media/share.png"]);
      assert.deepEqual(entry.share.slice(7, 9), ["1200", "630"]);
      assert.deepEqual(entry.twitter.slice(0, 4), ["summary_large_image", entry.title, entry.description, entry.share[6]]);
      if (moved.includes(entry.path)) {
        assert.equal(entry.noindex, false, entry.url);
        assert.equal(entry.canonical, url, entry.url);
        assert.equal(sitemap.has(entry.url), false, entry.url);
        assert.match(entry.refresh ?? "", /^0; url=\//, entry.url);
        continue;
      }
      assert.equal(entry.headings.length, 1, entry.url);
      assert.ok(entry.headings[0], entry.url);
      if (entry.noindex) {
        assert.equal(sitemap.has(entry.url) && entry.url === entry.canonical, false, entry.url);
        continue;
      }
      assert.equal(entry.canonical, entry.url);
      assert.ok(sitemap.has(entry.canonical), entry.url);
      assert.equal(sitemap.get(entry.canonical), entry.cutoff, entry.url);
      for (const [set, value] of [[titles, entry.title], [descriptions, entry.description], [canonicalUrls, entry.canonical]]) {
        assert.equal(set.has(value), false, entry.url + " duplicate: " + value);
        set.add(value);
      }
    }
    assert.equal(titles.size, sitemap.size, "Each sitemap entry is an indexable page");
    for (const path of ["404.html", "design/", low]) {
      assert.equal(metadata.find(entry => entry.url === url + path)?.noindex, true, path);
    }
    assert.deepEqual(metadata.filter(entry => entry.refresh).map(entry => entry.path).sort(), [...moved].sort());
    assert.deepEqual(metadata.find(entry => entry.url === url).headings, ["India"]);
    assert.deepEqual(metadata.find(entry => entry.url === url + "places/").headings, ["States"]);
    for (const path of [boundary, state, district, "fires/"]) assert.ok(sitemap.has(url + path), path);
    const identity = metadata.find(entry => entry.url === url).schemas[0]["@graph"];
    assert.deepEqual(identity.map(item => item["@type"]), ["Organization", "WebSite"]);
    for (const item of identity) assert.deepEqual(item.alternateName, ["FIMRA", "OpenFIMRA"]);
    const organizationLogo = await page.request.get(identity[0].logo);
    assert.equal(organizationLogo.headers()["content-type"], "image/png");
    const logo = await organizationLogo.body();
    assert.ok(logo.readUInt32BE(16) >= 112 && logo.readUInt32BE(20) >= 112);
    const crumbs = metadata.find(entry => entry.url === url + district).schemas[0];
    assert.equal(crumbs["@type"], "BreadcrumbList");
    assert.deepEqual(crumbs.itemListElement.map(item => item.item), [url, url + "places/", url + state, url + district]);
    const dataset = metadata.find(entry => entry.url === url + "data/").schemas[0];
    assert.equal(dataset["@type"], "Dataset");
    assert.ok(dataset.name && dataset.description.length >= 50 && dataset.description.length <= 5000);
    const share = await (await page.request.get(url + "media/share.png")).body();
    assert.ok(share.length < 300_000);
    assert.deepEqual([share.readUInt32BE(16), share.readUInt32BE(20)], [1200, 630]);
    console.log(`Search checks: ${parsed.length} HTML files, ${sitemap.size} sitemap entries`);
  } finally {
    await page.close();
  }
}

export async function checkRenderedHeadings(browser, url) {
  const page = await browser.newPage();
  try {
    await page.clock.setFixedTime(fixtureTime);
    const cases = [
      ["", "India", 2, "[data-summary]"],
      [state, "Demo State", 1, "[data-place-board] [data-observations]"],
      ["places/?place=demo-state-999", "Demo State", 1, "[data-place-board] [data-observations]"],
      ["places/#place=999-9999", "Demo District", 1, "[data-place-board] [data-observations]"],
    ];
    for (const [path, name, level, ready] of cases) {
      await page.goto(url + path);
      await page.locator(ready).waitFor();
      await page.getByRole("heading", { name, level, exact: true }).waitFor();
      assert.equal(await page.locator("h1").count(), 1, path);
      await page.getByRole("heading", { name, level: 1, exact: true }).waitFor();
      if (path.startsWith("places/?") || path.startsWith("places/#")) {
        assert.equal(await page.locator('meta[name="robots"]').getAttribute("content"), "noindex", path);
        assert.equal(await page.locator("[data-states-board], [data-legacy-place]").count(), 0, path);
      }
    }
    console.log(`${browser.browserType().name()}: ${cases.length} rendered heading and legacy address checks`);
  } finally {
    await page.close();
  }
}

export async function checkPublishedFacts(webkit, url, sizes) {
  const browser = await webkit.launch();
  async function read(page, path, javaScriptEnabled) {
    const place = path === state || path === district;
    const find = selector => page.locator(selector).filter({ visible: true }).first().innerText();
    const count = await find("[data-count]");
    const cutoff = await find("[data-cutoff]");
    assert.match(cutoff, /^Data as of .+ IST/);
    if (place) {
      const paragraph = page.locator("[data-place-season-text]");
      await paragraph.filter({ hasText: /1 Nov 2025 to 14 Apr 2026/ }).waitFor();
      await paragraph.filter({ hasText: /March and April were the busiest months/ }).waitFor();
      await paragraph.filter({ hasText: /count only NOAA-20 and NOAA-21 on the same 5 days: 11 this season and 17 last season/ }).waitFor();
      assert.doesNotMatch(await paragraph.innerText(), /%/);
      if (path === state) {
        assert.equal(await page.locator("[data-districts] tbody a").filter({ visible: true }).count(), 2);
        assert.equal(await paragraph.getByRole("link").first().getAttribute("href"),
          "/places/demo-state-999/second-district-10000/#season");
      } else {
        assert.equal(await page.locator("[data-back]").getAttribute("href"), "/" + state);
      }
      if (!javaScriptEnabled) {
        assert.equal(await page.locator("[data-large]").isVisible(), false);
        assert.equal(await page.getByText("Large possible fires", { exact: true }).filter({ visible: true }).count(), 0);
        assert.equal(await page.getByText("Loading past seasons…").isVisible(), false);
      }
      return [count, await find("[data-season-count]"), await find("[data-comparison]"), await paragraph.innerText()];
    }
    if (path === "places/") return [count, await find("[data-ranked] tbody tr td")];
    return [count, await find("[data-other]"), await find("[data-change]")];
  }
  try {
    await checkRenderedHeadings(browser, url);
    for (const viewport of Object.values(sizes)) {
      for (const colorScheme of ["light", "dark"]) {
        for (const [path, expected] of facts) {
          let without;
          for (const javaScriptEnabled of [false, true]) {
            const page = await browser.newPage({ viewport, colorScheme, javaScriptEnabled });
            try {
              await page.clock.setFixedTime(new Date(fixtureTime));
              await page.goto(url + path);
              if (javaScriptEnabled) await page.locator("[data-built][data-loaded]").waitFor();
              const found = await read(page, path, javaScriptEnabled);
              assert.deepEqual(found.slice(0, expected.length), expected, path);
              if (javaScriptEnabled) assert.deepEqual(found, without, "The same publication gives the same numbers");
              else without = found;
              assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path);
            } finally {
              await page.close();
            }
          }
        }
      }
    }
    console.log("WebKit static and live facts agree at 1440 px and 390 px in light and dark");
  } finally {
    await browser.close();
  }
}
