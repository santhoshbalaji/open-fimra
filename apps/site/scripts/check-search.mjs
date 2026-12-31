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
    assert.equal(metadata.find(entry => entry.url === url).title, "India forest fire map: satellite hotspots today | Open FIMRA");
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
    await checkReports(page, url, metadata, sitemap);
    await checkGuides(page, url, sitemap);
    await checkLiveSearchPages(browser, url);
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

async function checkLiveSearchPages(browser, url) {
  const page = await browser.newPage({
    permissions: ["geolocation"], geolocation: { longitude: 78.41, latitude: 22.46 },
  });
  try {
    await page.clock.setFixedTime(new Date(fixtureTime));
    await page.goto(url + "guides/forest-fires-near-me/");
    await page.getByRole("link", { name: "Use Near me on the map" }).click();
    const near = page.locator("[data-near-words]").filter({ hasText: /^You are in / });
    try {
      await near.waitFor({ timeout: 10_000 });
    } catch (cause) {
      const problem = await page.locator("[data-near-problem], [data-no-map], [data-failed]").filter({ visible: true }).allTextContents();
      throw new Error(`Near me did not find the fixture location at ${page.url()}. ${problem.join(" ")}`, { cause });
    }
    assert.equal(new URL(page.url()).searchParams.has("near"), false);

    await page.route("**/areas/state/999/summary.json", async route => {
      const response = await route.fetch();
      const summary = await response.json();
      summary.periods.last_24h.map_detections = 31;
      await route.fulfill({ response, json: summary });
    });
    await page.goto(url + state);
    const summary = page.locator("[data-place-summary]");
    await summary.filter({ hasText: "Satellites saw 31 hotspots" }).waitFor();
    assert.equal(await page.locator("[data-count]").innerText(), "31");
    await page.getByRole("button", { name: "7 days", exact: true }).click();
    assert.equal(await page.locator("[data-count]").innerText(), "80");
    assert.match(await summary.innerText(), /31 hotspots .+ in the 24 hours to 14 Apr 2026, 15:30 IST/);

    await page.goto(url + district);
    await page.getByRole("link", { name: "See all districts in Demo State" }).click();
    await page.locator("[data-built][data-loaded]").waitFor();
    assert.equal(new URL(page.url()).hash, "#districts");
    assert.equal(await page.locator("#districts tbody a:visible").count(), 2);
  } finally {
    await page.close();
  }
}

async function checkReports(page, url, metadata, sitemap) {
  await page.goto(url + "reports/");
  const listed = await page.locator("[data-report-list] a").evaluateAll(links => links.map(link => link.href));
  assert.equal(listed.length, 23, "Full Monday–Sunday weeks from 3 November to 12 April");
  assert.equal(listed[0], url + "reports/2026-w15/");
  assert.equal(listed.at(-1), url + "reports/2025-w45/");
  const number = text => Number(text.replaceAll(",", ""));
  for (const [i, href] of listed.entries()) {
    await page.goto(href);
    const { schemas, cutoff } = metadata.find(entry => entry.url === href);
    const [crumbs, article] = schemas[0]["@graph"];
    assert.equal(sitemap.get(href), fixtureTime.toISOString());
    assert.deepEqual(crumbs.itemListElement.map(item => item.item), [url, url + "reports/", href]);
    assert.equal(crumbs["@type"], "BreadcrumbList");
    assert.equal(article["@type"], "Article");
    assert.equal(article.dateModified, cutoff);
    const total = number(await page.locator("[data-report-total]").textContent());
    const dayRows = page.locator("[data-report-days] tbody tr");
    assert.equal(await dayRows.count(), 7);
    const published = new Date(await dayRows.last().locator("th").innerText() + " UTC");
    published.setUTCDate(published.getUTCDate() + 1);
    assert.equal(article.datePublished, published.toISOString().slice(0, 10));
    for (const section of ["days", "states"]) {
      const values = await page.locator(`[data-report-${section}] tbody td`).allTextContents();
      assert.equal(values.map(number).reduce((sum, count) => sum + count, 0), total, href);
    }
    assert.equal(await page.locator("[data-report-states] tbody a").count(), 36);
    assert.ok(await page.locator("[data-report-districts] tbody a").count() <= 10);
    assert.equal(await page.locator('a[rel="prev"]').evaluateAll(links => links[0]?.href), listed[i + 1]);
    assert.equal(await page.locator('a[rel="next"]').evaluateAll(links => links[0]?.href), listed[i - 1]);
    assert.equal(await page.locator("[data-public-notice] a[href='tel:112']").count(), 1);
    assert.deepEqual(await page.locator("header nav.wide a").allTextContents(), ["Map", "Fires", "States", "Season", "About the data"]);
    if (i === 0) {
      assert.equal(total, 89);
      assert.equal(await page.locator("[data-report-previous]").innerText(), "18");
      assert.equal(await page.locator("[data-report-states] tbody a").first().getAttribute("href"), "/" + state);
      assert.equal(await page.locator("[data-report-districts] tbody a").first().getAttribute("href"), "/" + district);
    }
  }
}

async function checkGuides(page, url, sitemap) {
  await page.goto(url + "guides/");
  const guides = ["forest-fires-near-me", "nasa-firms-india", "how-to-read-a-fire-map"];
  for (const slug of guides) {
    const path = `guides/${slug}/`;
    assert.ok(sitemap.has(url + path));
    assert.equal(await page.locator(`main a[href="/${path}"]`).count(), 1);
  }
  for (const slug of guides) {
    await page.goto(url + `guides/${slug}/`);
    const paragraphs = await page.locator("[data-guide] p").allTextContents();
    const words = paragraphs.join(" ").trim().split(/\s+/).length;
    assert.ok(words >= 250 && words <= 500, `${slug}: ${words} words`);
    assert.equal(await page.locator("[data-public-notice] a[href='tel:112']").count(), 1);
    assert.equal(await page.locator('footer a[href="/reports/"]').count(), 1);
    assert.equal(await page.locator('footer a[href="/guides/"]').count(), 1);
    if (slug === "forest-fires-near-me") {
      assert.equal(await page.locator('main a[href="/?near=1"]').count(), 1);
      const stateLinks = await page.locator("[data-guide-states] a").evaluateAll(links => links.map(link => link.href));
      assert.equal(stateLinks.length, 36);
      assert.ok(stateLinks.every(link => sitemap.has(link)));
    } else if (slug === "nasa-firms-india") {
      assert.equal(await page.locator('main a[href="https://firms.modaps.eosdis.nasa.gov/"]').count(), 1);
    }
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
        const other = page.locator("[data-other-districts]");
        assert.deepEqual(await other.locator("li a").allTextContents(), ["Second District"]);
        assert.equal(await other.getByRole("link", { name: "See all districts in Demo State" }).getAttribute("href"), "/" + state + "#districts");
      }
      if (!javaScriptEnabled) {
        assert.equal(await page.locator("[data-large]").isVisible(), false);
        assert.equal(await page.getByText("Large possible fires", { exact: true }).filter({ visible: true }).count(), 0);
        assert.equal(await page.getByText("Loading past seasons…").isVisible(), false);
      }
      const season = await find("[data-season-count]");
      const summary = await find("[data-place-summary]");
      assert.equal(summary, `Satellites saw ${count} hotspots in forest or tree cover in ${path === state ? "Demo State" : "Demo District"} in the 24 hours to 14 Apr 2026, 15:30 IST, and ${season} since 1 November.`);
      return [count, season, await find("[data-comparison]"), await paragraph.innerText(), summary];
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
