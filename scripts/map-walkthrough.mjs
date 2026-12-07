// Run after shell-walkthrough against the same synthetic workspace.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { chromium, expect as playwrightExpect } from 'playwright/test';

const { WEB, API, SHOTS } = process.env;
const expect = playwrightExpect.configure({ timeout: 25_000 });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let step;

async function check(page, name) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
  assert.deepEqual(violations.filter(v => ['serious', 'critical'].includes(v.impact))
    .map(v => ({ id: v.id, targets: v.nodes.map(node => node.target) })), [], name);
  await page.screenshot({ path: join(SHOTS, 'map-' + name + '.png') });
  console.log(name + ' — zero serious or critical axe violations');
}

async function checkLargeLabels(page) {
  const labels = [
    'प्रदर्शन वन प्रबंधन क्षेत्र की सीमा और स्थानीय भागों का नाम',
    'নমুনা বন ব্যবস্থাপনা এলাকার সীমানা এবং স্থানীয় অংশের নাম'
  ];
  await page.route(url => url.origin === API && url.pathname.endsWith('/workspaces/demo'), async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const map = await response.json();
    labels.forEach((label, i) => { map.levels[i].labels.en = label; });
    await route.fulfill({ response, json: map });
  });
  await page.reload();
  // The picker gets its rendered detections from MapLibre's idle event.
  await expect(page.locator('#detection-picker')).toBeEnabled();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    for (const size of ['label', 'body', 'subhead', 'title']) {
      for (const suffix of ['', '--line-height']) {
        const token = '--text-' + size + suffix;
        document.documentElement.style.setProperty(token, 2 * parseFloat(style.getPropertyValue(token)) + 'px');
      }
    }
  });
  await page.getByRole('button', { name: 'Layers and legend', exact: true }).press('Enter');
  const options = page.locator('.layer-options');
  for (const label of labels) {
    const checkbox = options.getByRole('checkbox', { name: new RegExp(label) });
    await expect(checkbox).toBeVisible();
    await checkbox.press('Space');
    await expect(checkbox).not.toBeChecked();
  }
  assert.ok(await options.evaluate(element => element.scrollWidth <= element.clientWidth),
    'Long layer labels must fit the phone panel at 200% text size');
  await check(page, 'large-labels-phone');
}

try {
  for (const [size, viewport] of [
    ['wall', { width: 1920, height: 1080 }],
    ['desktop', { width: 1366, height: 768 }],
    ['phone', { width: 390, height: 844 }]
  ]) {
    step = `${size} — sign in`;
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const tileHeaders = { 'access-control-allow-origin': WEB, 'content-type': 'application/vnd.mapbox-vector-tile' };
    let tiles = 'live';
    const tileRequests = new Map();
    await page.route(url => url.origin === API && /\/tiles\/(reference|detections)\//.test(url.pathname), route => {
      if (route.request().method() !== 'GET') return route.continue();
      const source = new URL(route.request().url()).pathname.includes('/tiles/reference/') ? 'reference' : 'detections';
      tileRequests.set(source, (tileRequests.get(source) ?? 0) + 1);
      if (tiles === 'error') return route.fulfill({ status: 503, headers: tileHeaders });
      if (tiles === 'empty' && source === 'detections') return route.fulfill({ status: 204, headers: tileHeaders });
      return route.continue();
    });

    await page.goto(WEB + '/monitor/map');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#username').fill('state.admin');
    await page.locator('#password').fill('demo');
    await page.locator('#kc-login').click();

    const picker = page.locator('#detection-picker');
    await expect(picker).toBeEnabled();
    if (size === 'wall') {
      await page.locator('.account-trigger').press('Enter');
      await page.getByRole('menuitemcheckbox', { name: 'Wall display', exact: true }).press('Enter');
      await expect(page.locator('fimra-root')).toHaveAttribute('data-wall-display', '');
    }
    const layersButton = page.getByRole('button', { name: 'Layers and legend', exact: true });
    const canvas = page.locator('.maplibregl-canvas');
    const alertRows = page.locator('.alert-panel .row-open');
    const detail = page.locator('fimra-side-panel.record-detail > section, hlm-sheet-content:has(#observation-heading)');
    const key = page.getByRole('region', { name: 'Map legend', exact: true });
    for (const theme of ['light', 'dark']) {
      const scenario = `${size}-${theme}`;
      step = `${scenario} — load the map`;
      tiles = 'live';
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(WEB + '/monitor/map');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(picker).toBeEnabled();
      await expect(key.getByRole('list', { name: 'Detection age' })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await check(page, `loaded-${scenario}`);

      step = `${scenario} — toggle layers and check the legend`;
      await layersButton.press('Enter');
      const options = page.locator('.layer-options');
      await expect(key).toHaveCount(0);
      if (size !== 'phone') {
        const panel = await page.locator('.layers-panel').boundingBox();
        const trigger = await layersButton.boundingBox();
        assert.ok(Math.abs(panel.x - trigger.x) <= 2 && Math.abs(panel.y + panel.height - trigger.y) <= 20,
          'Layers should open just above their trigger');
      }
      const legend = options.getByRole('list', { name: 'Visible layers' });
      await expect(legend).toContainText('Tree cover');
      await options.getByRole('checkbox', { name: 'Tree cover' }).press('Space');
      await expect(legend).not.toContainText('Tree cover');
      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'GET' && r.url().includes('/incidents?')),
        options.getByRole('checkbox', { name: 'Reported incidents' }).press('Space')
      ]);
      assert.equal(response.status(), 200, 'The incident layer must load.');
      await expect(legend).toContainText('Reported incidents');
      await expect(options.getByRole('checkbox', { name: 'Reported incidents' })).toBeChecked();
      await page.keyboard.press('Escape');
      await expect(options).toBeHidden();
      await expect(layersButton).toBeFocused();
      await expect(key.getByText('Reported incident', { exact: true })).toBeVisible();

      step = `${scenario} — select a detection by keyboard`;
      await picker.press('Space');
      const firstDetection = page.getByRole('option', { name: /· #\d+$/ }).first();
      await expect(firstDetection).toBeVisible();
      const detection = (await firstDetection.textContent()).trim().match(/#(\d+)$/)[1];
      await page.keyboard.press('Home');
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(url => url.searchParams.get('detection') === detection);
      await expect(detail.getByRole('heading', { name: 'Possible fire · Satellite observation' })).toBeVisible();
      const alertHeading = detail.getByRole('heading', { name: /^Case #\d+$/ });
      await expect(alertHeading).toBeVisible();
      const selectedAlert = (await alertHeading.textContent()).trim().match(/#(\d+)$/)[1];
      await expect(picker).toHaveText('Detection #' + detection);

      step = `${scenario} — leave the detection detail and clear the selection`;
      await expect(detail.getByRole('link', { name: 'Show on map', exact: true })).toHaveCount(0);
      if (size === 'phone') {
        await detail.getByRole('button', { name: 'Close map details' }).click();
      } else {
        await detail.getByRole('button', { name: 'Close map details' }).press('Escape');
      }
      await expect(detail).toBeHidden();
      await expect(picker).toBeFocused();
      await expect(picker).toHaveText('Select a detection');
      await expect(page).toHaveURL(url => !url.searchParams.has('alert') && !url.searchParams.has('detection'));

      step = `${scenario} — reselect the same detection and check its alert row`;
      await picker.press('Space');
      await page.getByRole('option', { name: new RegExp(`· #${detection}$`) }).click();
      await expect(page).toHaveURL(url => url.searchParams.get('detection') === detection);
      await expect(picker).toHaveText('Detection #' + detection);
      await expect(detail.getByRole('heading', { name: 'Case #' + selectedAlert, exact: true })).toBeVisible();
      await expect(detail.getByRole('link', { name: /^Open incident #/ })).toBeVisible();
      const currentRow = alertRows.and(page.locator('[aria-current=true]'));
      await expect(currentRow).toHaveAttribute('data-alert-id', selectedAlert);
      if (size !== 'phone') await expect(currentRow).toBeVisible();
      await check(page, `selected-${scenario}`);

      step = `${scenario} — open an alert from the list and check its timeline`;
      await page.goto(WEB + '/monitor/alerts');
      const row = alertRows.first();
      await expect(row).toBeVisible();
      const alert = await row.getAttribute('data-alert-id');
      const place = (await row.textContent()).split(' · Case #')[0].trim();
      const heading = detail.getByRole('heading', { name: 'Case #' + alert, exact: true });
      await row.press('Enter');
      await expect(heading).toBeFocused();
      await expect(detail.getByText(place, { exact: false }).first()).toBeVisible();
      await expect(detail.locator('fimra-timeline li').first()).toBeVisible();
      const location = await detail.getByText('Location', { exact: true }).locator('xpath=following-sibling::dd[1]').textContent();
      await expect(detail.locator('fimra-timeline')).not.toContainText(location);
      if (size !== 'phone') {
        assert.ok((await detail.boundingBox()).x > (await row.boundingBox()).x, 'Alert detail docks beside the list');
      }
      await check(page, `alert-detail-${scenario}`);
      step = `${scenario} — follow Show on map and restore alert row focus`;
      await page.reload();
      await expect(heading).toBeFocused();
      await detail.getByRole('link', { name: 'Show on map', exact: true }).click();
      await expect(page).toHaveURL(/\/monitor\/map\?.*#map$/);
      await expect(detail).toBeHidden();
      await expect(canvas).toBeFocused();
      await expect(page).toHaveURL(url => url.searchParams.get('alert') === alert);
      await page.goBack();
      await expect(heading).toBeFocused();
      await detail.getByRole('button', { name: 'Close case details' }).press('Escape');
      await expect(row).toBeFocused();

      step = `${scenario} — render the empty detection state`;
      tiles = 'empty';
      await page.goto(WEB + '/monitor/map');
      await expect(page.getByText('No detections in view', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
      await page.waitForLoadState('networkidle');
      await check(page, `empty-${scenario}`);

      step = `${scenario} — render the tile failure and open the alert list`;
      tiles = 'error';
      await page.reload();
      await expect(page.getByText('Some map data is missing', { exact: true })).toBeVisible();
      const status = page.getByRole('region', { name: 'Detection map' }).locator('fimra-state-region');
      await expect(status).toContainText('Reference tiles');
      await expect(status).toContainText('Fire detection tiles');
      await expect(page.getByText('No detections in view', { exact: true })).toHaveCount(0);
      if (size !== 'phone') {
        await expect(alertRows.first()).toBeVisible();
        await alertRows.first().click();
        await expect(detail.getByRole('heading', { name: /^Case #/ })).toBeVisible();
        await detail.getByRole('button', { name: 'Close map details' }).click();
      } else {
        await page.getByRole('button', { name: 'Menu', exact: true }).click();
        await page.getByRole('dialog', { name: 'Destinations' }).getByRole('link', { name: 'Cases', exact: true }).click();
        await expect(alertRows.first()).toBeVisible();
        await page.goBack();
        await expect(status).toContainText('Fire detection tiles');
      }
      await page.waitForLoadState('networkidle');
      await check(page, `tile-error-${scenario}`);

      step = `${scenario} — retry both tile sources and restore detections`;
      const failed = new Map(tileRequests);
      tiles = 'live';
      await status.getByRole('button', { name: 'Retry' }).click();
      for (const source of ['reference', 'detections']) {
        await expect.poll(() => tileRequests.get(source) ?? 0).toBeGreaterThan(failed.get(source) ?? 0);
      }
      await expect(picker).toBeEnabled();
      await expect(status.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    }
    if (size === 'phone') {
      step = 'phone-dark — fit long layer labels at 200% text size';
      await checkLargeLabels(page);
    }
    await context.close();
  }
} catch (cause) {
  throw new Error(`Map walkthrough failed during ${step}`, { cause });
} finally {
  await browser.close();
}
