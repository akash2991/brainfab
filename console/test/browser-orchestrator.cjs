// Private acceptance check. Live URL, or a disposable loopback test server with
// the real opt-in projection and a stubbed shared snapshot. Never log user text.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
(async()=>{let server,browser;
 try{
  let url=process.env.CONSOLE_URL;
  if(!url){assert.ok(process.env.FACTORY_PRIVATE_PARENT,'expected an opted-in manifest');server=await require('../server').serve({port:0});url=`http://127.0.0.1:${server.address().port}`;}
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});const page=await browser.newPage();page.setDefaultTimeout(8000);let errors=0;page.on('pageerror',()=>errors++);
  if(server)await page.route('**/api/snapshot*',r=>r.fulfill({json:{generatedAt:new Date().toISOString(),totals:{needsYou:0},factories:[]}}));
  for(const width of [1366,390]){
   await page.setViewportSize({width,height:844});await page.goto(url+'/orchestrator.html');await page.waitForSelector('#prompt-stream > ol > li');
   const stats=await page.evaluate(async()=>{
    const d=await(await fetch('/api/orchestrator?scope=all')).json(),raw=d.turns.filter(t=>t.role==='user').sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
    const lis=[...document.querySelectorAll('#prompt-stream > ol > li')];
    return {reviewed:raw.filter(t=>t.text!=null).length,withheld:raw.filter(t=>t.text==null).length,allMatch:raw.length===lis.length&&raw.every((t,i)=>{const e=lis[i];return e.dataset.turn===t.id&&e.querySelector('time').dateTime===t.at&&e.querySelector('.prompt-body').textContent===(t.text??'[Text unavailable pending privacy review.]')&&e.querySelector('.prompt-body').checkVisibility();}),separate:!document.querySelector('#assistant-updates').open&&document.querySelectorAll('#assistant-updates li').length===d.turns.filter(t=>t.role==='assistant').length,normalShell:document.querySelector('#tabs a.on')?.textContent==='Orchestrator'&&!!document.querySelector('#side .brand'),overflow:document.documentElement.scrollWidth>innerWidth||lis.some(e=>e.scrollWidth>e.clientWidth+2)};});
   assert.ok(stats.reviewed>0&&stats.allMatch&&stats.separate&&stats.normalShell&&!stats.overflow,'timeline order, privacy, layout or shell mismatch');
   for(const group of ['asks','sessions']){console.log(`${width}px: checking ${group} navigation`);await page.locator(`#prompt-stream nav a[href$="/${group}"]`).click();const selector=`#prompt-stream > details[id^="${group==='asks'?'ask':'session'}-"]`;const toggle=page.locator(selector+' > summary').first();await toggle.focus();await page.keyboard.press('Enter');const open=page.locator(selector+'[open]').first();await open.waitFor();assert.ok(await open.locator('li').evaluateAll(xs=>xs.every((x,i)=>!i||Date.parse(xs[i-1].querySelector('time').dateTime)<=Date.parse(x.querySelector('time').dateTime))));const link=open.locator('li .note a').first(),id=await link.textContent();await link.click();await page.waitForFunction(id=>document.activeElement?.id==='turn-'+id,id);}
   await page.locator('#prompt-stream nav a[href$="/brief"]').click();await page.getByRole('heading',{name:'Where things stand'}).waitFor();
   console.log(`${width}px: ${stats.reviewed} reviewed + ${stats.withheld} withheld prompts; chronology, shell, groups, keyboard and original links passed.`);
  }
  const wrong=await page.request.get(url+'/api/orchestrator?scope=unregistered-test-scope');const body=await wrong.json();assert.ok(!body.turns&&body.gaps?.length);assert.equal(errors,0);
 }finally{await browser?.close();if(server)await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e.message.replace(/^.*<[^\n]+$/gm,'[element omitted]').slice(0,1500));process.exitCode=1;});
