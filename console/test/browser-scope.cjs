// Run against the live local console; never log timeline contents.
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
(async()=>{
  const origin=process.env.CONSOLE_URL || 'http://127.0.0.1:4517';
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
  try {
    for(const width of [1366,390]) {
      const page=await browser.newPage({viewport:{width,height:900}});
      const errors=[]; page.on('pageerror',e=>errors.push(e.name));
      // FAC-102: the brainfab factory's id is its folder's name, agent-skills until the folder is renamed.
      for(const [hash,label] of [['agent-skills/orchestrator','Brainfab'],['all/home','All factories'],['freedo/home','freedo'],['brainfab/home','Brainfab'],['agent-skills/employees','Brainfab']]) {
        await page.goto(`${origin}/#/${hash}`);
        await page.waitForFunction(label=>document.querySelector('.eyebrow')?.textContent.endsWith(label),label,{timeout:60000});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        if(hash.endsWith('/home')) {
          const result=await page.evaluate(()=>{
            const agents=scoped().flatMap(f=>f.agents);
            const rows=[...document.querySelectorAll('.shift small')].map(e=>e.textContent);
            return {total:agents.length,matched:agents.filter(a=>rows.some(row=>row.endsWith(' / '+a.pane))).length};
          });
          assert.equal(result.total,result.matched);
        }
      }
      assert.ok(await page.evaluate(()=>{
        const a={workspace:'w',tab:'t',pane:'p',session:'one',label:'Agents'};
        return uniquePlacements([a,{...a},{...a,pane:'p2',session:'two'}]).length===2;
      }));
      await page.goto(`${origin}/#/not-registered-test/home`);
      await page.getByText('Factory not registered',{exact:true}).waitFor();
      assert.equal(await page.locator('.floor').count(),0);
      assert.deepEqual(errors,[]);
      console.log(`${width}px scoped timeline, aliases, home placements, deduplication and invalid route passed`);
      await page.close();
    }
  } finally {await browser.close();}
})().catch(e=>{console.error(e.message);process.exitCode=1});
