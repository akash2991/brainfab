// Read-only acceptance check against the live console. No snapshot contents are logged.
// PLAYWRIGHT_MODULE, CHROME_PATH and CONSOLE_URL may override the local installation.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert = require('node:assert/strict');

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  const failures = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', () => failures.push('uncaught browser error'));
    for (const width of [390, 1366]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(process.env.CONSOLE_URL || 'http://localhost:4517');
      await page.waitForSelector('#tabs a');
      const tabs = await page.locator('#tabs a').evaluateAll(links => links.map(a => a.hash).filter(Boolean));
      assert.ok(tabs.length, 'expected navigation links');
      for (const hash of tabs) {
        await page.locator('#tabs a').filter({ visible: true }).evaluateAll((links, hash) => links.find(a => a.hash === hash).click(), hash);
        await page.waitForFunction(hash => location.hash === hash && document.querySelector('#tabs a.on')?.hash === hash, hash);
        const result = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth + 1,
          clipped: [...document.querySelectorAll('#view .grow')].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'hidden').length }));
        if (result.overflow || result.clipped) failures.push(`${width}px ${hash}: viewport overflow=${result.overflow}, clipped labels=${result.clipped}`);
      }
    }
  } finally { await browser.close(); }
  assert.equal(failures.length, 0, failures.join('\n'));
}
check().catch(err => { console.error(err.message); process.exitCode = 1; });
