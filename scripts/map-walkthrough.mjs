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
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': no sideways scroll');
  await page.screenshot({ path: join(SHOTS, 'map-' + name + '.png') });
  console.log(name + ' — zero serious or critical axe violations');
}

/** The panel's number and the dots drawn come from one query: counted dots plus steady heat rings. */
async function dotsAgree(panel) {
  await expect.poll(async () => {
    const text = await panel.innerText();
    const counted = Number(/^(\d+)$/m.exec(text)?.[1]);
    const steady = Number(/(\d+) places? with steady heat/.exec(text)?.[1] ?? 0);
    const inView = Number(/Hotspots in view\s*(\d+)/.exec(text)?.[1]);
    return inView === counted + steady;
  }).toBe(true);
}

try {
  for (const [size, viewport] of [['desktop', { width: 1366, height: 768 }], ['phone', { width: 390, height: 844 }]]) {
    step = `${size} — sign in`;
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    let tiles = 'live';
    await page.route(url => url.origin === API && url.pathname.includes('/tiles/detections/'), route =>
      tiles === 'error' ? route.fulfill({ status: 503, headers: { 'access-control-allow-origin': WEB } }) : route.continue());
    await page.goto(WEB + '/');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#username').fill('state.admin');
    await page.locator('#password').fill('demo');
    await page.locator('#kc-login').click();
    await expect(page).toHaveURL(url => url.pathname === '/map');
    const panel = page.getByRole('complementary', { name: 'Work panel' });

    for (const theme of ['light', 'dark']) {
      const scenario = `${size}-${theme}`;
      step = `${scenario} — load the map`;
      tiles = 'live';
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(WEB + '/?workspace=demo');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(panel.getByRole('heading', { level: 1, name: 'Demo State' })).toBeVisible();
      await expect(panel.getByText('Possible fires, not confirmed.')).toBeVisible();
      await expect(page.getByRole('region', { name: 'Map key' })).toBeVisible();
      await dotsAgree(panel);
      await page.waitForLoadState('networkidle');
      await check(page, `loaded-${scenario}`);

      step = `${scenario} — reach every dot by keyboard`;
      const list = panel.locator('details.fold');
      await list.locator('summary').press('Enter');
      const cases = list.getByRole('button', { name: /^Case \d+/ });
      const choose = panel.getByRole('button', { name: 'Choose', exact: true });
      for (let index = 0; ; index++) {
        assert.ok(index < await cases.count(), 'A case in view has a unit, so its lead can be chosen');
        await cases.nth(index).press('Enter');
        await expect(page).toHaveURL(url => url.searchParams.has('alert'));
        await expect(panel.getByRole('heading', { level: 1, name: /^Case \d+ · / })).toBeFocused();
        await expect(panel.getByRole('heading', { name: 'Satellite passes' })).toBeVisible();
        if (await choose.isVisible()) break;
        await page.goBack();
        if (await list.getAttribute('open') === null) await list.locator('summary').press('Enter');
      }

      step = `${scenario} — choose the lead from the duty list`;
      await choose.click();
      const chooser = panel.locator('fimra-lead-chooser');
      await expect(chooser.getByRole('heading', { name: 'Choose the lead' })).toBeFocused();
      await expect(chooser.getByRole('searchbox', { name: 'Search people' })).toBeVisible();
      await expect(chooser.getByRole('radio').first()).toBeVisible();
      await check(page, `lead-${scenario}`);
      await chooser.getByRole('button', { name: 'Cancel', exact: true }).click();
      await panel.getByRole('button', { name: 'Demo State' }).press('Enter');
      await expect(page).toHaveURL(url => !url.searchParams.has('alert') && !url.searchParams.has('detection'));

      step = `${scenario} — open a work list and a case`;
      await panel.getByRole('button', { name: /^Needs a unit/ }).click();
      await expect(page).toHaveURL(url => url.searchParams.get('work') === 'needs_unit');
      await expect(panel.getByRole('heading', { level: 1, name: 'Needs a unit' })).toBeVisible();
      await panel.getByRole('button', { name: /^Case \d+/ }).first().click();
      await expect(panel.getByRole('heading', { level: 1, name: /^Case \d+ · / })).toBeFocused();
      await expect(panel.getByText(/^(Due|Late|Due now)/).first()).toBeVisible();
      await expect(panel.getByText('Next step:')).toBeVisible();
      await expect(panel.getByRole('button', { name: 'More' })).toBeVisible();
      await expect(panel.getByRole('heading', { name: 'Satellite passes' })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await check(page, `case-${scenario}`);

      await page.goBack();
      await page.goBack();
      await expect(panel.getByRole('heading', { level: 1, name: 'Demo State' })).toBeVisible();

      step = `${scenario} — go down one unit and back`;
      await panel.getByRole('region', { name: 'Circles' }).getByRole('button').first().click();
      await expect(page).toHaveURL(url => url.searchParams.get('unitPath') === 'ds.c1' || url.searchParams.get('unitPath') === 'ds.c2');
      await dotsAgree(panel);
      await panel.getByRole('button', { name: 'Demo State' }).click();
      await expect(page).toHaveURL(url => !url.searchParams.has('unitPath'));

      step = `${scenario} — large fires and layers`;
      await panel.getByRole('button', { name: /^Large fires/ }).click();
      await expect(page).toHaveURL(url => url.searchParams.get('large') === '1');
      await panel.getByRole('button', { name: 'All hotspots' }).click();
      const layers = page.getByRole('button', { name: 'Layers', exact: true });
      await layers.click();
      const options = page.getByRole('group', { name: 'Layers' });
      await options.getByRole('checkbox', { name: 'Tree cover' }).press('Space');
      await expect(options.getByRole('checkbox', { name: 'Tree cover' })).not.toBeChecked();
      await options.getByRole('checkbox', { name: 'Tree cover' }).press('Space');
      await page.keyboard.press('Escape');
      await expect(options).toBeHidden();

      step = `${scenario} — the lists still work when hotspot tiles fail`;
      tiles = 'error';
      await page.reload();
      await expect(page.getByText('Some map data is missing. The lists still work.')).toBeVisible();
      await expect(panel.getByRole('heading', { name: 'Work now' })).toBeVisible();
      await check(page, `tile-error-${scenario}`);
    }
    await context.close();
  }
} catch (cause) {
  throw new Error(`Map walkthrough failed during ${step}`, { cause });
} finally {
  await browser.close();
}
