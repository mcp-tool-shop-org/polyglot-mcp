import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';

const root = new URL(process.argv[2]);
const axe = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ colorScheme: 'light' });
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === root.origin) return route.continue();
    return route.abort();
  });
  async function visit(url) {
    const response = await page.goto(url.href);
    assert.equal(response?.status(), 200, url.href);
    await page.evaluate(() => document.fonts.ready.then(() => true));
  }
  for (const width of [320, 375, 768, 1280]) {
    await page.setViewportSize({ width, height: 812 });
    await visit(root);
    const contentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(contentWidth <= width, 'Page is ' + contentWidth + 'px at ' + width + 'px');
    if (width !== 375) continue;
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':focus').getAttribute('href'), '#main');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'main');
    const toggle = page.locator('header summary');
    await toggle.focus();
    await page.keyboard.press('Enter');
    assert.ok(await page.locator('header details nav[aria-label] a').first().isVisible());
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('nav:not([aria-label])').count(), 0);
    for (const table of await page.locator('table').all()) {
      assert.ok(await table.locator('th[scope=col]').count());
      assert.ok(await table.locator('th[scope=row]').count());
    }
    console.log('Keyboard navigation and mobile table semantics passed');
  }
  const pages = readdirSync('dist/handbook', { recursive: true })
    .filter(file => file.endsWith('index.html'));
  assert.ok(pages.length, 'No handbook pages built');
  for (const file of pages) {
    const url = new URL('handbook/' + file.slice(0, -'index.html'.length), root);
    await visit(url);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light', url.href);
    await page.addScriptTag({ path: axe });
    const failures = await page.evaluate(async () => {
      const report = await window.axe.run(document, { runOnly: ['color-contrast'] });
      return report.violations.flatMap(rule => rule.nodes.map(n => [n.target, n.failureSummary]));
    });
    assert.deepEqual(failures, [], url.href + ' ' + JSON.stringify(failures));
  }
  console.log('Light contrast passed on ' + pages.length + ' handbook pages');
} finally {
  await browser.close();
}
