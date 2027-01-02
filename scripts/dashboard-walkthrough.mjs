import assert from 'node:assert/strict';
import { isAbsolute, join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { chromium, expect } from 'playwright/test';

const { WEB, API, SHOTS } = process.env;
assert.ok(WEB && API && SHOTS && isAbsolute(SHOTS), 'Set WEB, API and an absolute screenshot directory outside the checkout.');
const loadedPath = '/dashboard?hours=144&class=inside&unitPath=ds.c1';
const emptyPath = '/dashboard?hours=1&class=fixed_heat_source';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

async function check(page, label) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  assert.deepEqual(violations.filter(item => item.impact === 'serious' || item.impact === 'critical')
    .map(item => ({ id: item.id, elements: item.nodes.map(node => node.target) })), [], label);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + ' page overflows');
  await page.screenshot({ path: join(SHOTS, label + '.png') });
  console.log(label + ' — zero serious or critical axe violations');
}

try {
  for (const [size, viewport] of [
    ['wall', { width: 1920, height: 1080 }],
    ['desktop', { width: 1366, height: 768 }],
    ['phone', { width: 390, height: 844 }]
  ]) {
    const context = await browser.newContext({ viewport, colorScheme: 'light', reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(25_000);
    await page.goto(WEB + loadedPath);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#username').fill('state.admin');
    await page.locator('#password').fill('demo');
    await page.locator('#kc-login').click();

    const dashboard = page.locator('fimra-dashboard');
    const heading = page.getByRole('heading', { level: 1, name: 'Dashboard', exact: true });
    const active = dashboard.getByRole('link', { name: 'Active cases', exact: true });
    const chart = dashboard.locator('fimra-class-chart');
    const tables = dashboard.locator('table');
    const total = tables.locator('tfoot td').first();
    await expect(active).toBeVisible();
    await expect(dashboard.locator('fimra-page-header')).toContainText(/\(Circle\) · Inside tree cover · Last 6 days/);
    await expect(dashboard.locator('fimra-page-header time')).toContainText('IST');
    await expect(dashboard.locator('fimra-stat-tile time')).toHaveCount(0);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await dashboard.evaluate(el => { el.scrollTop = 0; });
      await expect(chart).toBeVisible();
      const count = (await total.innerText()).trim();
      assert.ok(Number(count) > 0);
      await expect(chart.locator('p span').last()).toHaveText(count);
      await check(page, 'loaded-' + size + '-' + theme);

      if (size === 'phone') {
        await dashboard.getByRole('button', { name: 'Filters', exact: true }).click();
        const sheet = page.getByRole('dialog', { name: 'Filters' });
        await expect(sheet.getByRole('button', { name: /^Unit / })).toBeVisible();
        await check(page, 'filters-' + size + '-' + theme);
        await sheet.getByRole('button', { name: 'Done' }).click();
        await expect(dashboard.getByRole('button', { name: 'Filters', exact: true })).toBeFocused();
        await tables.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(SHOTS, 'loaded-details-phone-' + theme + '.png') });
      }

      await page.goto(WEB + emptyPath);
      await expect(dashboard.getByText('No detections in this period. Try a different period or unit.')).toBeVisible();
      await expect(total).toHaveText('0');
      await expect(chart).toHaveCount(0);
      await check(page, 'empty-' + size + '-' + theme);
      if (size === 'phone') {
        await tables.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(SHOTS, 'empty-details-phone-' + theme + '.png') });
      }

      // Fail only the feed-health part so the seeded detection data stays available.
      const summary = url => url.origin === API && url.pathname.endsWith('/summary');
      await page.route(summary, async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), feedHealth: null, feedHealthUnavailable: true } });
      });
      await page.goto(WEB + loadedPath);
      await expect(dashboard.getByText('Feed health could not load', { exact: true })).toBeVisible();
      await expect(total).toHaveText(count);
      await check(page, 'feed-error-' + size + '-' + theme);
      if (size === 'phone') {
        await dashboard.getByRole('heading', { name: 'Feed health' }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(SHOTS, 'feed-error-details-phone-' + theme + '.png') });
      }
      await page.unroute(summary);
      await dashboard.getByRole('button', { name: 'Retry' }).click();
      await expect(dashboard.getByText('Feed health could not load', { exact: true })).toHaveCount(0);
    }

    const values = () => dashboard.locator('dd, td, time').allTextContents();
    const before = await values();
    // Low bandwidth sits in the account menu, or in the menu drawer on a phone.
    if (size === 'phone') {
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await page.getByRole('group', { name: 'Display' }).getByRole('button', { name: 'Low bandwidth' }).click();
      await page.keyboard.press('Escape');
    } else {
      await page.locator('.account-trigger').click();
      await page.getByRole('menuitemcheckbox', { name: 'Low bandwidth' }).click();
      await page.keyboard.press('Escape');
    }
    await expect(chart).toHaveCount(0);
    assert.deepEqual(await values(), before);

    const tiles = dashboard.locator('fimra-stat-tile a');
    // Case tiles open the matching Cases tab; the field report tile's count matches its list.
    const caseLists = { 'Active cases': null, 'Overdue cases': 'due_now', 'Waiting for a report': 'waiting_report',
      'My area': null, 'Near the tree cover boundary': 'needs_unit', 'Needs a unit': 'needs_unit' };
    for (const label of (await tiles.allTextContents()).map(text => text.trim())) {
      const link = dashboard.getByRole('link', { name: label, exact: true });
      const target = new URL(await link.getAttribute('href'), WEB);
      const fieldReports = label === 'Awaiting review';
      if (!fieldReports) {
        assert.ok(label in caseLists, 'Known case tile ' + label);
        assert.equal(target.pathname, '/cases', label);
        assert.equal(target.searchParams.get('workspace'), 'demo', label);
        assert.equal(target.searchParams.get('unitPath'), 'ds.c1', label);
        const work = caseLists[label];
        assert.equal(target.searchParams.get('work'), work, label);
        await link.click();
        const tab = page.getByRole('group', { name: 'Work lists' }).getByRole('button', { pressed: true });
        await expect(tab).toHaveText(new RegExp('^\\s*' + ({ due_now: 'Due now', waiting_report: 'Waiting for a report', needs_unit: 'Needs a unit' }[work] ?? 'All')));
        if (work === 'waiting_report') {
          for (const theme of ['light', 'dark']) {
            await page.emulateMedia({ colorScheme: theme });
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await check(page, 'waiting-for-report-' + size + '-' + theme);
          }
        }
      } else {
        const countID = await link.getAttribute('aria-describedby');
        const expected = Number((await dashboard.locator('#' + countID).innerText()).replaceAll(',', ''));
        assert.equal(target.pathname, '/returns/field');
        for (const [key, value] of Object.entries({ workspace: 'demo', hours: '144', class: 'inside', unitPath: 'ds.c1' })) {
          assert.equal(target.searchParams.get(key), value, label);
        }
        assert.equal(target.searchParams.get('decision'), 'pending');
        const matchesList = url => url.origin === API && url.pathname.endsWith('/submissions') && url.searchParams.get('limit') !== '1'
          && ['hours', 'class', 'unitPath', 'decision'].every(key => url.searchParams.get(key) === target.searchParams.get(key));
        const [response] = await Promise.all([page.waitForResponse(response => matchesList(new URL(response.url()))), link.click()]);
        const records = await response.json();
        assert.equal(records.counts.pending ?? 0, expected, label);
        await expect(page.getByRole('list', { name: 'Active filters' })
          .getByRole('button', { name: 'Remove filter Awaiting review' })).toBeVisible();
        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await check(page, 'awaiting-review-' + size + '-' + theme);
        }
        console.log(label + ' — ' + expected + ' in both the tile and its destination list');
      }
      await page.goBack();
      await expect(heading).toBeVisible();
      await expect(active).toBeVisible();
      await expect(chart).toHaveCount(0);
    }
    console.log(size + ' — every dashboard tile opens its list');
    await context.close();
  }
} finally {
  await browser.close();
}
