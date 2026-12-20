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
      for(const scope of ['all','agent-skills','freedo']) {
        const base=`${url}/#/${scope}`;
        for(const old of ['runs/closed','orchestrator/sessions/S1','spend','work/costs']) {
          const prompts=old.startsWith('runs')||old.startsWith('orchestrator');
          await p.goto(`${base}/${old}`);
          await p.waitForURL(`${base}/${prompts?'orchestrator':'work'}`);
          await p.locator(prompts?'#prompt-stream':'.work-coverage').waitFor();
          assert.equal(await p.locator('.session-entry,.session-filters,.work-views,.spark').count(),0);
          assert.equal(await p.locator('a').filter({hasText:/^(Sessions|Worker sessions|Spend|Cost breakdown)$/i}).count(),0);
          if(!prompts) {
            assert.equal(await p.locator('#view .card').count(),4);
            assert.deepEqual(await p.locator('#view h3').evaluateAll(nodes=>nodes.map(n=>n.firstChild.textContent.trim())),['Trouble','By harness','Sessions']);
            assert.equal(await p.locator('.work-ledger,.work-row').count(),0);
          }
          assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        }
      }
      assert.deepEqual(errors,[]);
      console.log(`${width}px: legacy redirects, single ledger, project-scoped Work layout and responsive layout passed`);
      await p.close();
    }
  } finally { await b.close(); }
})().catch(e=>{console.error(e.message.slice(0,250));process.exitCode=1;});
