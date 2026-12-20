// Read-only acceptance on the existing loopback console. Set LOCAL_TIMELINE_ASSETS=1
// to overlay this checkout's changed static assets in this browser only, before integration.
const assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
(async()=>{const url=new URL(process.env.CONSOLE_URL||'http://127.0.0.1:4517');assert.equal(url.hostname,'127.0.0.1');
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{for(const width of [1366,390]){
  const page=await browser.newPage({viewport:{width,height:844},timezoneId:'Asia/Kolkata'});page.setDefaultTimeout(10000);let errors=0;page.on('pageerror',()=>errors++);
  if(process.env.LOCAL_TIMELINE_ASSETS==='1')for(const asset of ['app.js','orchestrator.js','orchestrator.css'])await page.route(url.origin+'/'+asset,r=>r.fulfill({path:path.join(__dirname,'../public',asset)}));
  if(process.env.LOCAL_TIMELINE_ASSETS==='1'&&process.env.FACTORY_PRIVATE_PARENT)await page.route(url.origin+'/api/orchestrator?scope=all',r=>r.fulfill({json:require('../lib/orchestrator').capture(process.env.FACTORY_PRIVATE_PARENT)}));
  await page.goto(url.origin+'/#/all/orchestrator',{waitUntil:'domcontentloaded'});await page.waitForSelector('#prompt-stream > ol > li');await page.waitForFunction(()=>!document.getElementById('refresh').disabled);
  const result=await page.evaluate(async()=>{const d=await(await fetch('/api/orchestrator?scope=all')).json();const rows=d.turns.filter(t=>t.role==='user').sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));const list=[...document.querySelectorAll('#prompt-stream > ol > li')];
   let matched=list.length===rows.length,compact=true,firstView=0,measure=true;
   for(const [i,e] of list.entries()){const t=rows[i],b=e.querySelector('button'),body=e.querySelector('.prompt-body');if(e.getBoundingClientRect().top>=0&&body.getBoundingClientRect().top<innerHeight)firstView++;
    matched&&=e.dataset.turn===t.id&&e.querySelector('time').dateTime===t.at&&!e.querySelector('a');if(b){compact&&=body.textContent.length<=181&&b.getAttribute('aria-expanded')==='false';b.click();}matched&&=body.textContent===(t.text??'Text unavailable.');measure&&=body.clientWidth<760&&body.scrollWidth<=body.clientWidth+1;if(b)b.click();}
   return {total:list.length,reviewed:rows.filter(t=>t.text!=null).length,firstView,matched,compact,measure,overflow:document.documentElement.scrollWidth>innerWidth,day:document.querySelector('.prompt-day').textContent===new Intl.DateTimeFormat(undefined,{dateStyle:'long'}).format(new Date(rows[0].at)),direct:!document.querySelector('#timeline-options,#assistant-updates')&&document.querySelector('#prompt-stream nav').textContent==='TimelineBy intentBy session'};});
  assert.ok(result.matched&&result.compact&&result.measure&&result.day&&result.direct&&!result.overflow&&result.firstView>=2,JSON.stringify(result));
  const action=page.locator('#prompt-stream > ol button').first();await action.focus();await page.keyboard.press('Enter');assert.equal(await action.getAttribute('aria-expanded'),'true');await page.keyboard.press('Enter');assert.equal(await action.getAttribute('aria-expanded'),'false');
  for(const group of ['asks','sessions']){await page.locator(`#prompt-stream nav a[href$="/${group}"]`).click();const selector=`#prompt-stream > details[id^="${group==='asks'?'ask':'session'}-"]`;
   await page.locator(selector+' > summary').first().click();const open=page.locator(selector+'[open]').first();await open.waitFor();assert.equal(await open.locator('li a').count(),0);
   const correct=await page.evaluate(async({selector,group})=>{const d=await(await fetch('/api/orchestrator?scope=all')).json(),rows=d.turns.filter(t=>t.role==='user').sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));const gs=[...document.querySelectorAll(selector)];let prev=Infinity;return gs.every(g=>{const key=g.id.slice(g.id.indexOf('-')+1),matched=rows.filter(t=>{const keys=group==='sessions'?t.sessions:t.topics;return key==='unassigned'?!keys.length:keys.map(String).includes(key);});const observed=[...g.querySelectorAll('li')].map(e=>e.dataset.turn);const at=Date.parse(matched[0]?.at)||-Infinity,ordered=key==='unassigned'||at<=prev;prev=at;return ordered&&JSON.stringify(observed)===JSON.stringify(matched.map(t=>t.id));});},{selector,group});assert.ok(correct,'group assignment/order mismatch');}
  assert.equal(errors,0);console.log(`${width}px: ${result.reviewed}/${result.total} reviewed prompts, ${result.firstView} rows in first viewport; local dates, exact expansion, grouping and wrapping passed.`);await page.close();
 }}finally{await browser.close();}
})().catch(e=>{console.error(e.message.split('\n')[0]);process.exitCode=1;});
