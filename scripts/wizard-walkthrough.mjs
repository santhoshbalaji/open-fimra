// Headless walkthrough of the first-run wizard, run by `make wizard-walkthrough`
// in the Playwright container. It signs in as the demo administrator on an
// empty install, chooses the state from the made-up Fire Map, lists units from
// pasted rows, and saves a screenshot of each screen to SHOTS (outside the
// repository), in Chromium and in WebKit.
//
// Environment: WEB (web app address), API (API address), MAIL (mail catcher
// address), SHOTS (output folder) and SETUP_CODE.
import assert from 'node:assert/strict';
import AxeBuilder from '@axe-core/playwright';
import { chromium, expect, webkit } from 'playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const { WEB, API, MAIL, MAIL_FROM, SHOTS, SETUP_CODE } = process.env;
const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };
mkdirSync(SHOTS, { recursive: true });
let shot = 0;
const save = async (page, name) => {
  shot += 1;
  const file = join(SHOTS, `${String(shot).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  console.log('Saved', file);
};
// A screen at 1440 and 390 in light, and at 1440 in dark.
const pictures = async (page, name, prefix = '') => {
  shot += 1;
  for (const [size, viewport, theme] of [['desktop', desktop, 'light'], ['phone', phone, 'light'], ['desktop', desktop, 'dark']]) {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS, `${prefix}${String(shot).padStart(2, '0')}-${name}-${size}-${theme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
};

async function signIn(browser, username, viewport = desktop) {
  const context = await browser.newContext({ viewport, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto(WEB);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
  return page;
}

async function captureStep(page, name, progress, nextAction, show = null) {
  shot += 1;
  for (const [size, viewport] of [['desktop', desktop], ['phone', phone]]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.locator('fimra-setup-wizard, fimra-bootstrap').evaluate(element => { element.scrollTop = 0; });
      if (show) await show.scrollIntoViewIfNeeded();
      if (size === 'phone') {
        await expect(page.getByText(progress, { exact: true })).toBeInViewport();
        if (nextAction) await expect(nextAction).toBeInViewport();
      }
      const { violations } = await new AxeBuilder({ page }).include('main')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
      const serious = violations.filter(item => item.impact === 'serious' || item.impact === 'critical');
      const label = `${name} ${size} ${theme}`;
      assert.deepEqual(serious.map(item => ({ id: item.id, elements: item.nodes.map(node => ({ target: node.target, summary: node.failureSummary })) })), [], label);
      await page.screenshot({ path: join(SHOTS, `${String(shot).padStart(2, '0')}-${name}-${size}-${theme}.png`) });
      console.log(label, '— zero serious or critical axe violations');
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

const rows = [
  ['North Circle', 'Circle', '', ''],
  ['Hill Division', 'Division', 'North Circle', 'North Hills; Middle Vale'],
  ['Lake Division', 'Division', 'North Circle', 'South Lake; Middle Vale'],
  ['Old Range', 'Range', 'Nowhere', '']
].map(row => row.join('\t')).join('\n');

const apple = await webkit.launch();
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  // WebKit sees the first screen before setup starts.
  const early = await signIn(apple, 'state.admin');
  await early.getByRole('heading', { name: 'Set up Open FIMRA' }).waitFor();
  await early.locator('#state-choice').selectOption('97');
  await pictures(early, 'state', 'webkit-');
  await early.context().close();

  const page = await signIn(browser, 'state.admin', phone);
  const button = name => page.getByRole('button', { name, exact: true });
  const continueButton = button('Continue');
  const step = async name => {
    const heading = page.locator('#step-heading');
    await expect(heading).toHaveText(name, { timeout: 30_000 });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
  };
  await page.getByRole('heading', { name: 'Set up Open FIMRA' }).waitFor();
  await page.getByLabel('Setup code').fill(SETUP_CODE);
  await page.locator('#state-choice').selectOption('97');
  await expect(page.getByLabel('Workspace name')).toHaveValue('Demo State');
  await captureStep(page, 'state', 'Step 1 of 6: State', button('Start setup'));
  await button('Start setup').click();

  await step('Levels');
  const progress = page.locator('.setup-progress summary');
  await progress.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.setup-progress').getByRole('button')).toHaveCount(6);
  await expect(page.locator('.setup-progress').getByRole('button', { name: 'State Done' })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByLabel('Hindi label for level 5').fill('बीट (वन)');
  await captureStep(page, 'levels', 'Step 2 of 6: Levels', button('Save levels'));
  await button('Save levels').click();

  await step('Units');
  await page.getByText('Units of Demo State').waitFor();
  await captureStep(page, 'units-empty', 'Step 3 of 6: Units', button('Add unit'));
  await button('Add from Excel').click();
  await page.getByLabel('Or paste rows from a sheet').fill(rows);
  await button('Check the rows').click();
  await page.getByText('3 of 4 rows are ready to add.').waitFor();
  await captureStep(page, 'units-excel-check', 'Step 3 of 6: Units', null, page.locator('.checked-rows'));
  await button('Add 3 units').click();
  await page.getByText('3 units added.').waitFor();
  await page.getByText('These rows were not added:').waitFor();
  await captureStep(page, 'units-list', 'Step 3 of 6: Units', continueButton);
  await continueButton.click();

  await step('People');
  await page.getByText('Or invite officers by email').click();
  const invite = page.locator('.invite-form');
  await invite.getByLabel('Email').fill('division.officer@example.invalid');
  await invite.getByLabel('Role', { exact: true }).click();
  await page.locator('hlm-select-item', { hasText: 'Division officer' }).click();
  await invite.getByLabel('Unit', { exact: true }).click();
  await page.locator('hlm-select-item', { hasText: /^\s*Hill Division/ }).click();
  await invite.getByRole('button', { name: 'Invite', exact: true }).click();
  await page.getByText('Invitation saved.').waitFor();
  await captureStep(page, 'people', 'Step 4 of 6: People', continueButton);
  await continueButton.click();

  await step('Starter forms');
  await page.locator('.pack-forms > li').first().waitFor();
  await captureStep(page, 'starter-forms', 'Step 5 of 6: Starter forms', button('Switch on the starter forms'));
  await button('Switch on the starter forms').click();
  await page.getByText('The starter forms are on.', { exact: true }).waitFor();
  await continueButton.click();

  await step('Finish');
  const finish = button('Finish and open the map');
  await captureStep(page, 'finish', 'Step 6 of 6: Finish', finish);
  await finish.click();
  await expect(page).toHaveURL(/\/map/);
  await page.goto(WEB + '/settings/setup?workspace=demo-state');
  await button('Reopen setup').click();
  await step('Finish');
  await finish.click();
  await expect(page).toHaveURL(/\/map/);
  await page.setViewportSize(desktop);
  await page.locator('.compact-alerts .row-open').first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2000);
  await save(page, 'map-admin');

  // New fires arrive after the units: the Middle Vale one waits at North
  // Circle, with both divisions suggested.
  assert.equal((await page.request.post(`http://${API}/walkthrough/fire-map/new`)).status(), 204);
  await page.waitForTimeout(8000);
  const needsUnit = async target => {
    await target.goto(WEB + '/cases?workspace=demo-state&queue=triage');
    await target.locator('.alert-panel .row-open').first().click({ timeout: 60_000 });
    await target.getByRole('button', { name: 'Assign to unit' }).click();
    await expect(target.locator('#assignment-unit option', { hasText: 'Suggested' })).toHaveCount(2);
  };
  await needsUnit(page);
  await pictures(page, 'needs-a-unit');
  await page.goto(WEB + '/settings/units?workspace=demo-state');
  await page.getByText('Units of Demo State').waitFor();
  await pictures(page, 'settings-units');

  // The Fire Map is now an hour old: every page says so.
  assert.equal((await page.request.post(`http://${API}/walkthrough/fire-map/late`)).status(), 204);
  await page.waitForTimeout(8000);
  await page.goto(WEB + '/map?workspace=demo-state');
  await page.locator('.fire-data-late').waitFor({ timeout: 30_000 });
  await pictures(page, 'fire-data-late');
  await page.goto(WEB + '/settings/setup?workspace=demo-state');
  await page.getByText('The data is more than 30 minutes old.', { exact: false }).waitFor();
  await pictures(page, 'settings-fire-data-late');

  const officer = await signIn(browser, 'division.officer');
  await officer.locator('.compact-alerts .row-open').first().waitFor({ timeout: 60_000 });
  await officer.waitForTimeout(2000);
  await save(officer, 'map-division-officer');

  const mail = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const query = new URLSearchParams({ q: `from:"${MAIL_FROM}" subject:"You are invited to Open FIMRA"` });
  await mail.goto(MAIL + '/search?' + query);
  await mail.getByText('You are invited to Open FIMRA').first().click();
  await mail.getByText('Sign in at').first().waitFor();
  await save(mail, 'invitation-email');

  // WebKit: each wizard step again, the units, Needs a unit and the late note.
  const safari = await signIn(apple, 'state.admin');
  await expect(safari).toHaveURL(/\/map/, { timeout: 30_000 });
  await safari.goto(WEB + '/settings/setup?workspace=demo-state');
  await safari.getByRole('button', { name: 'Reopen setup', exact: true }).click();
  for (const name of ['State', 'Levels', 'Units', 'People', 'Starter forms', 'Finish']) {
    await safari.locator('.setup-steps button', { hasText: name }).first().click();
    await expect(safari.locator('#step-heading')).toHaveText(name);
    await safari.waitForTimeout(500);
    await pictures(safari, 'step-' + name.toLowerCase().replace(' ', '-'), 'webkit-');
  }
  await safari.getByRole('button', { name: 'Finish and open the map', exact: true }).click();
  await expect(safari).toHaveURL(/\/map/);
  await needsUnit(safari);
  await pictures(safari, 'needs-a-unit', 'webkit-');
  await safari.goto(WEB + '/map?workspace=demo-state');
  await safari.locator('.fire-data-late').waitFor({ timeout: 30_000 });
  await pictures(safari, 'fire-data-late', 'webkit-');
} finally {
  await browser.close();
  await apple.close();
}
