import assert from 'node:assert/strict';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { chromium, expect as playwrightExpect } from 'playwright/test';

const { WEB, API, SHOTS } = process.env;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const desktop = { width: 1536, height: 864 };
const laptop = { width: 1366, height: 768 };
const phone = { width: 390, height: 844 };
const menu = ['Map', 'Cases', 'Returns', 'Preparation', 'Dashboard'];
const expect = playwrightExpect.configure({ timeout: 25_000 });

async function signIn(page, username, path = '/') {
  page.setDefaultTimeout(60_000);
  await page.goto(WEB + path);
  await page.getByRole('button', { name: /^(Sign in|साइन इन करें)$/u }).click();
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
}

async function axe(page, label, selectors) {
  const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']);
  for (const selector of selectors) builder.include(selector);
  const { violations } = await builder.analyze();
  const serious = violations.filter(item => item.impact === 'serious' || item.impact === 'critical');
  assert.deepEqual(serious.map(v => ({ id: v.id, elements: v.nodes.map(node => ({ target: node.target, summary: node.failureSummary })) })), [], label);
  console.log(label + ' — zero serious or critical axe violations');
}

async function checkMonitorType(page, wall) {
  const selectors = ['.map-key', '.alert-scan .row-open', '.scan-line', '.next-action', '.queue-freshness'];
  for (const selector of selectors) {
    const label = page.locator(selector + ':visible').first();
    await expect(label).toBeVisible();
    const expectedSize = wall ? '24px' : selector.endsWith('.row-open') ? '15px' : '13px';
    await expect(label).toHaveCSS('font-size', expectedSize);
  }
  const overflowing = await page.locator(
    '.map-pane, .map-key, .alert-panel, .queue-heading, .alert-scan, .scan-line'
  ).evaluateAll(elements => elements.filter(element => element.scrollWidth > element.clientWidth + 1)
    .map(element => element.className));
  assert.deepEqual(overflowing, [], 'Monitor labels fit their containers');
}

async function toggleWallDisplay(page, checked) {
  const account = page.locator('.account-trigger');
  await account.press('Enter');
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Wall display', exact: true });
  await expect(toggle).toHaveAttribute('aria-checked', String(checked));
  await toggle.press('Enter');
  await expect(toggle).toBeHidden();
  await expect(account).toBeFocused();
}

async function checkWallDisplay(page) {
  await toggleWallDisplay(page, false);
  await expect(page.locator('fimra-root')).toHaveAttribute('data-wall-display', '');
  await page.reload();
  await expect(page.locator('fimra-root')).toHaveAttribute('data-wall-display', '');
  await expect(page.locator('#detection-picker')).toBeEnabled();
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await checkMonitorType(page, true);
    await axe(page, 'Wall display 1920x1080 ' + theme, []);
    await page.screenshot({ path: join(SHOTS, 'wall-on-1920x1080-' + theme + '.png') });
  }
  await toggleWallDisplay(page, true);
  await expect(page.locator('fimra-root')).not.toHaveAttribute('data-wall-display');
  await checkMonitorType(page, false);
}

async function openDrawer(page, label = 'Menu') {
  await page.getByRole('button', { name: label, exact: true }).click();
  const drawer = page.getByRole('dialog', { name: label });
  await expect(drawer.getByRole('heading', { name: label })).toBeVisible();
  return drawer;
}

async function checkTopBar(page) {
  await page.setViewportSize(laptop);
  const nav = page.getByRole('navigation', { name: 'Pages' });
  const map = nav.getByRole('link', { name: 'Map', exact: true });
  const canvas = page.locator('.maplibregl-canvas');
  await expect.poll(() => canvas.evaluate(element =>
    Math.abs(element.width - element.closest('.map-pane').clientWidth * devicePixelRatio))).toBeLessThan(2);
  await expect(map).toHaveAttribute('aria-current', 'page');
  await page.locator('.brand').focus();
  await page.keyboard.press('Tab');
  await expect(map).toBeFocused();
  await page.keyboard.press('Tab');
  const cases = nav.getByRole('link', { name: 'Cases', exact: true });
  await expect(cases).toBeFocused();
  await page.screenshot({ path: join(SHOTS, 'top-bar-keyboard.png') });
  await cases.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Cases' })).toBeFocused();
  await expect(cases).toHaveAttribute('aria-current', 'page');
  const firstAlert = page.locator('.alert-panel .row-open').first();
  await expect(firstAlert).toBeVisible();
  assert.ok((await firstAlert.boundingBox()).y < 460, 'The first case row starts above y=460 at 1366 × 768');
  const views = page.getByRole('navigation', { name: 'Cases' });
  await views.getByRole('link', { name: 'Incidents', exact: true }).click();
  await expect(page).toHaveURL(/\/cases\/incidents/);
  await expect(cases).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Map', level: 1 })).toBeFocused();
}

async function checkLayoutMatrix() {
  const sizes = [
    [2560, 1440, 1, 'top'],
    [1920, 1080, 1, 'top'],
    [1536, 864, 1.25, 'top'],
    [1366, 768, 1, 'top'],
    [1280, 800, 1, 'top'],
    [1024, 768, 1, 'top'],
    [768, 1024, 1, 'phone'],
    [390, 844, 1, 'phone']
  ];
  for (const [locale, lang, map, menuLabel, pages] of [
    ['en-IN', 'en', 'Map', 'Menu', 'Pages'],
    ['hi-IN', 'hi', 'नक्शा', 'मेनू', 'पृष्ठ']
  ]) {
    for (const deviceScaleFactor of [1, 1.25]) {
      const context = await browser.newContext({ viewport: desktop, deviceScaleFactor, locale, reducedMotion: 'reduce' });
      const page = await context.newPage();
      await signIn(page, 'state.admin');
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.getByRole('heading', { name: map, level: 1 })).toBeVisible();
      await expect(page.locator('#detection-picker')).toBeEnabled();
      for (const [width, height, scale, layout] of sizes.filter(size => size[2] === deviceScaleFactor)) {
        await page.setViewportSize({ width, height });
        await expect(page.locator('fimra-root')).not.toHaveAttribute('data-wall-display');
        const menuButton = page.getByRole('button', { name: menuLabel, exact: true });
        const nav = page.getByRole('navigation', { name: pages });
        await expect(nav.getByRole('link', { name: map, exact: true })).toHaveAttribute('aria-current', 'page');
        if (layout === 'phone') {
          await expect(menuButton).toBeVisible();
          await expect(page.locator('.top-nav')).toHaveCount(0);
          await expect(page.locator('.bottom-tabs')).toBeVisible();
        } else {
          await expect(menuButton).toHaveCount(0);
          await expect(page.locator('.bottom-tabs')).toHaveCount(0);
          assert.ok(await page.locator('.top-nav a').evaluateAll(links =>
            links.every(link => link.scrollWidth <= link.clientWidth + 1)), 'All menu names fit');
        }
        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const label = `${width}x${height}-${scale}x-${lang}-${theme}`;
          assert.deepEqual(await page.evaluate(() => [
            document.documentElement, ...document.querySelectorAll('.topbar, .bottom-tabs, main, .page-content')
          ].filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.className)), [], label);
          if (lang === 'en' && [1536, 1920].includes(width)) await checkMonitorType(page, false);
          await axe(page, 'Shell ' + label, []);
          await page.screenshot({ path: join(SHOTS, 'shell-' + label + '.png') });
          if (layout === 'phone') {
            const drawer = await openDrawer(page, menuLabel);
            await expect(drawer.getByRole('button', { name: lang === 'hi' ? 'बंद करें' : 'Close', exact: true })).toBeVisible();
            await expect(drawer.getByRole('link')).toHaveCount(2);
            await axe(page, 'Phone menu ' + label, ['.shell-drawer']);
            await page.screenshot({ path: join(SHOTS, 'menu-' + label + '.png') });
            await page.keyboard.press('Escape');
            await expect(menuButton).toBeFocused();
          }
        }
        if (lang === 'en' && width === 1920) await checkWallDisplay(page);
      }
      await context.close();
    }
  }
}

try {
  for (const [username, settings, start, heading, title] of [
    ['state.admin', ['Setup', 'Layers', 'Forms', 'Duty list', 'Response times', 'GIS link', 'Field phones'], '/', 'Map', 'Map'],
    ['division.officer', ['Forms', 'GIS link', 'Field phones'], '/returns/field?decision=approved', 'Returns', 'Field reports'],
    ['beat.guard', ['GIS link', 'Field phones'], '/map?unitPath=ds.c2', 'Map', 'Map'],
    ['no.role', [], '/settings/layers', 'Restricted access', 'Restricted access']
  ]) {
    console.log('Checking ' + username);
    const context = await browser.newContext({ viewport: desktop, colorScheme: 'light', reducedMotion: 'reduce' });
    const page = await context.newPage();
    await signIn(page, username, start);
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name: heading })).toBeFocused();
    await expect(page).toHaveTitle(title + ' · Open FIMRA');
    if (username === 'no.role') {
      await expect(page.getByText('Ask your workspace administrator', { exact: false })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Switch account' })).toBeVisible();
      await expect(page.locator('fimra-demo-map')).toHaveCount(0);
      await expect(page.locator('.top-nav')).toHaveCount(0);
      for (const [size, viewport] of [['desktop', desktop], ['phone', phone]]) {
        await page.setViewportSize(viewport);
        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await axe(page, `Restricted access ${size} ${theme}`, ['main']);
          await page.screenshot({ path: join(SHOTS, `restricted-${size}-${theme}.png`) });
        }
      }
      await page.getByRole('button', { name: 'Switch account' }).click();
      await expect(page.locator('#username')).toBeVisible();
    } else {
      const nav = page.getByRole('navigation', { name: 'Pages' });
      await expect(nav.getByRole('link')).toHaveCount(menu.length);
      for (const label of menu) await expect(nav.getByRole('link', { name: label, exact: true })).toBeVisible();
      await expect(page.locator('.workspace-name')).not.toBeEmpty();
      const account = page.locator('.account-trigger');
      const visibleName = await account.locator('.user-name').textContent();
      await expect(account).toHaveAccessibleName(`Account for ${visibleName.trim()}`);
      await account.click();
      await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: settings.length > 1 ? 'Settings' : settings[0] })).toBeFocused();
      const sections = page.getByRole('navigation', { name: 'Settings sections' });
      await expect(sections.getByRole('link')).toHaveCount(settings.length);
      for (const label of settings) await expect(sections.getByRole('link', { name: label, exact: true })).toBeVisible();
      if (username === 'state.admin') {
        await sections.getByRole('link', { name: 'Duty list', exact: true }).click();
        await expect(page).toHaveTitle('Duty list · Open FIMRA');
        await expect(page.getByRole('heading', { name: 'Schedule a shift' })).toBeVisible();
        await sections.getByRole('link', { name: 'Response times', exact: true }).click();
        await expect(page).toHaveTitle('Response times · Open FIMRA');
        await expect(page.getByRole('heading', { name: 'Season response targets' })).toBeVisible();
      }
      if (username !== 'state.admin') {
        await page.goto(WEB + '/settings/layers');
        await expect(page.getByRole('heading', { name: 'Restricted access' })).toBeVisible();
        await expect(page.locator('fimra-layers')).toHaveCount(0);
      }
      if (username === 'beat.guard') {
        await page.keyboard.press('Control+k');
        const dialog = page.getByRole('dialog', { name: 'Search destinations' });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('button', { name: /Forms|Layers|Setup|Duty list|Response times|State|National returns/ })).toHaveCount(0);
        await dialog.getByRole('textbox').fill('Situation');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/\/returns\/situation/);
        await expect(dialog).toBeHidden();
        await expect(page.getByRole('heading', { level: 1, name: 'Returns' })).toBeFocused();
        await page.goto(WEB + '/reports/situation?period=hours&reportHours=168');
        await expect(page).toHaveURL(/\/returns\/situation\?.*reportHours=168/);
      }
    }
    await context.close();
  }

  const context = await browser.newContext({ viewport: desktop, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  await signIn(page, 'state.admin');
  await expect(page.getByRole('heading', { name: 'Map', level: 1 })).toBeVisible();
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  await expect(page.locator('fimra-monitor-filters')).toBeVisible();
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await skip.focus();
  const originalURL = page.url();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await expect(page).toHaveURL(originalURL);
  const nav = page.getByRole('navigation', { name: 'Pages' });
  await checkTopBar(page);
  const alerts = nav.getByRole('link', { name: 'Cases', exact: true });
  await alerts.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Cases' })).toBeFocused();
  await expect(page).toHaveTitle('Cases · Open FIMRA');
  await expect(page.getByText('Cases page opened.', { exact: true })).toHaveAttribute('role', 'status');
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Map', level: 1 })).toBeFocused();
  for (const [size, viewport] of [['desktop', desktop], ['phone', phone]]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      if (size === 'phone') {
        await expect(page.locator('.account-trigger')).toHaveCount(0);
        await openDrawer(page);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeFocused();
      }
      const search = page.getByRole('button', { name: /^Search\b/ });
      await search.click();
      const palette = page.getByRole('dialog', { name: 'Search destinations' });
      await expect(palette.getByRole('textbox')).toBeFocused();
      await axe(page, `Palette ${size} ${theme}`, ['.shell-palette']);
      await page.keyboard.press('Escape');
      await expect(palette).toBeHidden();
      await expect(search).toBeFocused();
    }
  }

  console.log('Checking map detection history');
  const detailHeading = page.getByRole('heading', { level: 2, name: /^(Case|Detection) #\d+$/ });
  await page.setViewportSize(desktop);
  await expect(page.locator('#detection-picker')).toBeEnabled();
  await page.locator('#detection-picker').press('Space');
  await page.getByRole('option', { name: /· #\d+$/ }).first().click();
  await expect(page).toHaveURL(/detection=/);
  await expect(detailHeading).toBeFocused();
  await page.reload();
  await expect(detailHeading).toBeFocused();
  await page.goBack();
  await expect(detailHeading).toBeHidden();

  // Force small API pages so the real cursor and detail endpoints can be tested
  // with the small synthetic dataset used by the development stack.
  await page.route(url => url.origin === API && url.pathname.endsWith('/alerts') && url.searchParams.has('queue'), async route => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '2');
    await route.continue({ url: url.href });
  });
  console.log('Checking alert list history');
  await page.setViewportSize({ width: 390, height: 300 });
  await page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Cases', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Cases' })).toBeFocused();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const filters = page.getByRole('dialog', { name: 'Filters' });
  await filters.getByRole('combobox', { name: 'Period' }).selectOption('custom');
  await filters.getByRole('spinbutton', { name: 'Hours back from now' }).fill('144');
  await filters.getByRole('button', { name: 'Apply period' }).click();
  await expect(page).toHaveURL(/hours=144/);
  const unit = filters.getByRole('button', { name: 'Unit All assigned units' });
  await unit.press('Enter');
  const search = filters.getByRole('searchbox', { name: 'Search units' });
  await expect(search).toBeFocused();
  await search.fill('Hill Division');
  await expect(filters.getByText('1 unit found.')).toHaveAttribute('role', 'status');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(filters.getByRole('button', { name: 'Hill Division (Division)' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/unitPath=ds\.c1\.d1/);
  await expect(filters.getByRole('button', { name: 'Unit Hill Division (Division)' })).toBeFocused();
  await filters.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Remove filter Hill Division (Division)' }).click();
  await expect(page).not.toHaveURL(/unitPath=/);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page).toHaveURL(/cursor=/);
  await expect(page.getByText('Page 2', { exact: true })).toBeVisible();
  const listURL = page.url();
  const list = page.locator('.alert-panel');
  const row = list.locator('.row-open').last();
  await expect(row).toBeVisible();
  await list.evaluate(element => { element.scrollTop = 36; });
  // Use the position at selection, after the row has been brought into view.
  await row.scrollIntoViewIfNeeded();
  const offset = await list.evaluate(element => element.scrollTop);
  assert.ok(offset > 0, 'The list must scroll to exercise position restoration.');
  const selection = (await row.innerText()).trim();
  assert.match(selection, /^.+ · Case #\d+$/);
  await row.click();
  await expect(page).toHaveURL(/alert=/);
  await expect(detailHeading).toBeFocused();
  await page.reload();
  await expect(detailHeading).toBeFocused();
  assert.match(page.url(), /hours=144/);
  assert.match(page.url(), /cursor=/);
  await page.goBack();
  await expect(page).toHaveURL(listURL);
  await expect(list.getByRole('button', { name: selection, exact: true })).toBeVisible();
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(offset);
  console.log('The alert selection, filter, cursor and list position survived reload and Back.');
  await page.setViewportSize(desktop);
  await page.locator('.account-trigger').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'You signed out' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await context.close();
  await checkLayoutMatrix();
} finally {
  await browser.close();
}
