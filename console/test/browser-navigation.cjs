// Read-only checks on the canonical console. No prompt data is logged.
const assert = require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
(async()=>{
  const url=process.env.CONSOLE_URL||'http://127.0.0.1:4517';
  const b=await chromium.launch({executablePath:process.env.CHROME_PATH});
  try {
    for(const width of [1366,390]) {
      const p=await b.newPage({viewport:{width,height:900}});
      p.setDefaultTimeout(60000);
      const errors=[];
      p.on('pageerror',e=>errors.push(e.name));
      // FAC-102: the brainfab factory's id is its folder's name, agent-skills until the folder is renamed.
      for(const scope of ['all','agent-skills','freedo']) {
        const base=`${url}/#/${scope}`;
        for(const old of ['runs/closed','orchestrator/sessions/S1']) {
          await p.goto(`${base}/${old}`);
          await p.waitForURL(`${base}/orchestrator`);
          await p.locator('#prompt-stream').waitFor();
          assert.equal(await p.locator('.session-entry,.session-filters').count(),0);
        }
        await p.goto(`${base}/work`);
        await p.locator('#view .cards').waitFor();
        assert.equal(p.url(),`${base}/work`);
        assert.equal(await p.locator('#view .card').count(),4);
        assert.deepEqual(await p.locator('#view h3').evaluateAll(nodes=>nodes.map(n=>n.firstChild.textContent.trim())),['Trouble','By harness','Sessions']);
        assert.equal(await p.locator('.work-ledger,.work-usage,.work-coverage,.work-views,.spark').count(),0);
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        await p.locator('#tabs').getByRole('link',{name:'Spend',exact:true}).click();
        await p.locator('.spark').waitFor();
        assert.equal(p.url(),`${base}/spend`);
        await p.reload();
        await p.locator('.spark').waitFor();
        assert.equal(p.url(),`${base}/spend`);
        assert.deepEqual(await p.locator('#view h3').allTextContents(),['Per day','By model','By persona','By ticket','By factory']);
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        await p.locator('#tabs').getByRole('link',{name:'Work',exact:true}).click();
        await p.locator('#view .grid2').first().waitFor();
        assert.equal(p.url(),`${base}/work`);
      }
      assert.deepEqual(errors,[]);
      console.log(`${width}px: separate original Work and Spend, scope, reload, and prompt-only legacy routes passed`);
      await p.close();
    }
  } finally { await b.close(); }
})().catch(e=>{console.error(e.message.slice(0,250));process.exitCode=1;});
