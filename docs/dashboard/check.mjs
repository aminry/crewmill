import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
globalThis.process.chdir(import.meta.dirname);
const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto('http://127.0.0.1:4350');
    for (const color of ['light', 'dark']) {
      if (color === 'dark') await page.getByLabel('Theme').click();
      for (const button of await page.locator('nav button').all()) {
        await button.click();
        const title = await page.locator('h1').innerText();
        assert(
          await page.evaluate(
            () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
          ),
          title,
        );
        await page.screenshot({
          path: title.replace(' ', '-') + '-' + width + '-' + color + '.png',
          fullPage: true,
        });
      }
    }
    await page.locator('nav button').first().click();
    await page.locator('article .primary').first().click();
    await page.getByText('Simulate passkey confirmation').click();
    assert.equal(await page.locator('article').count(), 2);
    await page.close();
  }
} finally {
  await browser.close();
}
