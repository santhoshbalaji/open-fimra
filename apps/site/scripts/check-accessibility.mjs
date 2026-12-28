import assert from "node:assert/strict";
import AxeBuilder from "@axe-core/playwright";

async function checkAxisText(page) {
  await page.waitForFunction(() => [...document.querySelectorAll("text.chart-axis")]
    .filter(text => text.checkVisibility())
    .every(text => {
      const size = Number.parseFloat(getComputedStyle(text).fontSize) * Math.abs(text.getScreenCTM()?.a ?? 1);
      return Math.abs(size - 12) < .05;
    }), undefined, { timeout: 10_000 });
}

async function checkAtlasLayout(page, label, scope) {
  const problems = await page.evaluate(scope => {
    const region = scope ? document.querySelector(scope) : document;
    const controls = region?.querySelectorAll("a[href], button, input:not([type=hidden]), select, summary, textarea, [role=option]") ?? [];
    const small = [];
    const invalidProse = [];
    for (const control of controls) {
      if (!control.checkVisibility() || control.closest("[inert]")) continue;
      if (control.matches("a[data-prose-link][href]")) {
        const paragraph = control.closest("p, li");
        const sentence = paragraph?.cloneNode(true);
        sentence?.querySelectorAll("a[data-prose-link]").forEach(link => link.remove());
        if (!paragraph || !/[\p{L}\p{N}]/u.test(sentence.textContent) ||
            control.closest("nav, table, [data-public-notice], .atlas-control") ||
            getComputedStyle(control).display !== "inline") invalidProse.push(control.textContent.trim());
        continue;
      }
      const rect = control.getBoundingClientRect();
      // A native checkbox or radio can delegate the full pointer target to its label.
      const targets = control.matches("input[type=radio], input[type=checkbox]") ? [...control.labels] : [];
      if ([rect, ...targets.map(target => target.getBoundingClientRect())].some(box => box.width >= 43.99 && box.height >= 43.99)) continue;
      small.push(`${control.localName} ${control.getAttribute("aria-label") ?? control.textContent.trim().slice(0, 60)} (${rect.width.toFixed(1)} × ${rect.height.toFixed(1)})`);
    }
    return {
      small, invalidProse, overflow: document.documentElement.scrollWidth - innerWidth,
    };
  }, scope);
  assert.deepEqual(problems.invalidProse, [], `${label} has invalid inline prose exceptions`);
  assert.deepEqual(problems.small, [], `${label} has targets smaller than 44 × 44 CSS pixels`);
  assert.ok(problems.overflow <= 0, `${label} overflows by ${problems.overflow}px`);
  await checkAxisText(page);
}

export async function axe(page, label, scope) {
  await checkAtlasLayout(page, label, scope);
  const audit = new AxeBuilder({ page });
  if (scope) audit.include(scope);
  const { violations } = await audit.analyze();
  assert.deepEqual(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(n => n.target) })), [], label);
  console.log(`${label}: zero axe violations`);
}
