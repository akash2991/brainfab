// Read-only navigation checks against the canonical console. No prompt data is logged.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
(async()=>{
  const url = process.env.CONSOLE_URL || 'http://127.0.0.1:4517';
  const b = await chromium.launch({executablePath:process.env.CHROME_PATH});
  try {
    for (const width of [1366,390]) {
      const p=await b.newPage({viewport:{width,height:900}});
      p.setDefaultTimeout(60000);
      const errors=[];
      p.on('pageerror',e=>errors.push(e.name));
      for (const scope of ['all','agent-skills']) {
        const base=`${url}/#/${scope}`;
        await p.goto(`${base}/runs/closed`);
        await p.locator('nav[aria-label="Filter sessions"] a[aria-current][href$="/closed"]').waitFor();
        assert.equal(p.url(),`${base}/orchestrator/sessions/closed`);
        assert.equal(await p.locator('#prompt-stream').count(),0);
        assert.equal(await p.locator('#tabs a').filter({hasText:/^(Sessions|Spend)$/}).count(),0);
        await p.locator('nav[aria-label="orchestrator views"] a').first().click();
        const input=p.locator('#prompt-stream input[type=search]');
        await input.fill('navigation-fixture-query');
        await p.getByRole('link',{name:'Worker sessions',exact:true}).click();
        await p.locator('.session-entry').first().waitFor();
        await p.goBack();
        await input.waitFor();
        assert.equal(await input.inputValue(),'navigation-fixture-query');
        await p.goto(`${base}/spend`);
        await p.locator('.spark').first().waitFor();
        assert.equal(p.url(),`${base}/work/costs`);
        await p.getByRole('link',{name:'Activity',exact:true}).click();
        await p.getByText('Recorded cost · 14 days',{exact:true}).waitFor();
        assert.equal(await p.locator('.spark').count(),0);
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        await p.goBack();
        await p.locator('.spark').first().waitFor();
        assert.equal(p.url(),`${base}/work/costs`);
      }
      await p.goto(`${url}/#/freedo/runs`);
      await p.locator('nav[aria-label="orchestrator views"]').waitFor();
      assert.equal(await p.locator('#prompt-stream').count(),0);
      assert.deepEqual(errors,[]);
      console.log(`${width}px: consolidated navigation, scoped legacy links, search, filters and Back passed`);
      await p.close();
    }
  } finally { await b.close(); }
})().catch(e=>{console.error(e.message.slice(0,300));process.exitCode=1;});
