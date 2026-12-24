// Real-browser acceptance for paired owner-only reading, on a disposable server,
// HOME and transcript. Nothing real is read or written; never prints prompt text.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
(async()=>{const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bf-owner-browser-')));process.env.HOME=home;
 const root=path.join(home,'project'),parent='00000000-0000-4000-9000-000000000009',folder=path.join(root,'.agent-brain'),dir=path.join(home,'.pi/agent/sessions','--'+root.split('/').filter(Boolean).join('-')+'--'),source=path.join(dir,'fixture_'+parent+'.jsonl'),cfgDir=path.join(home,'private'),config=path.join(cfgDir,'review.json');
 fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(folder,{recursive:true});fs.mkdirSync(cfgDir,{mode:0o700});fs.writeFileSync(source,JSON.stringify({type:'session',id:parent,cwd:root})+'\n');
 let last=null,n=0;const append=(role,text)=>{const id=String(++n).padStart(8,'0');fs.appendFileSync(source,JSON.stringify({type:'message',id,parentId:last,timestamp:new Date(Date.now()+n).toISOString(),message:{role,content:[{type:'text',text}]}})+'\n');last=id;return id;};
 const db=new DatabaseSync(path.join(folder,'orchestrator.db'));db.exec('create table project(root);create table owner(agent_session);create table decisions(id);');db.prepare('insert into project values(?)').run(root);db.prepare('insert into owner values(?)').run(source);db.close();
 const {digest}=require('../lib/orchestrator'),store=require('../lib/prompt-state');const first=append('user','first reviewed ask');append('assistant','History reply alpha');append('user','History ask beta with password: hunter2');
 fs.writeFileSync(config,JSON.stringify({root,parent,first,turns:{[first]:{digest:digest('first reviewed ask'),text:'first reviewed ask',topics:[]}},routes:{},topics:{}}),{mode:0o600});process.env.FACTORY_PRIVATE_PARENT=config;
 const server=await require('../server').serve({port:0}),origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(6000);let errors=0;page.on('pageerror',()=>errors++);
  await page.route('**/api/snapshot*',r=>r.fulfill({json:{generatedAt:new Date().toISOString(),totals:{},factories:[]}}));
  await page.goto(origin+'/#/all/orchestrator');await page.locator('tr[data-turn="00000001"]').waitFor();
  assert.equal(await page.getByText('History reply alpha').count(),0,'shared view shows no unreviewed text');
  await page.getByRole('button',{name:'Show my private text'}).click();await page.getByLabel('Owner code').fill(store.withStore(config,true,d=>store.grant(d,'pair',parent)));await page.getByRole('button',{name:'Show private text',exact:true}).click();
  await page.getByText('Private reading is on in this tab only',{exact:false}).waitFor();await page.getByText('History reply alpha').waitFor();
  const beta=page.locator('tr[data-turn="00000003"] td[data-column="Prompt"]');assert.equal((await beta.textContent()).includes('[sensitive content withheld]'),true);assert.equal(await page.getByText('hunter2',{exact:false}).count(),0);
  assert.equal(await page.locator('tr[data-turn="00000003"] td[data-column="Status"] details').count(),0,'no decision controls on private text');
  // A new prompt and reply arrive while this tab stays open: no reload, no click.
  let t0=Date.now();const p=append('user','New free form prompt gamma');await page.locator(`tr[data-turn="${p}"]`).getByText('New free form prompt gamma').waitFor();const promptMs=Date.now()-t0;
  t0=Date.now();append('assistant','Reply delta for gamma');await page.locator(`tr[data-turn="${p}"] td[data-column="Response"]`).getByText('Reply delta for gamma').waitFor();const replyMs=Date.now()-t0;
  assert.ok(promptMs<3000&&replyMs<3000,`arrival too slow: ${promptMs}/${replyMs}ms`);
  const ids=await page.locator('.prompt-ledger tbody tr').evaluateAll(xs=>xs.map(x=>x.dataset.turn));assert.deepEqual(ids,[p,'00000003','00000001'],'newest first, history kept');
  const other=await browser.newPage();await other.route('**/api/snapshot*',r=>r.fulfill({json:{generatedAt:new Date().toISOString(),totals:{},factories:[]}}));await other.goto(origin+'/#/all/orchestrator');await other.locator(`tr[data-turn="${p}"]`).waitFor();assert.equal(await other.getByText('New free form prompt gamma').count(),0,'another tab is not unlocked');await other.close();
  await page.getByRole('button',{name:'Lock private text'}).click();await page.getByRole('button',{name:'Show my private text'}).waitFor();assert.equal(await page.getByText('History reply alpha').count(),0);
  await page.getByRole('button',{name:'Show my private text'}).click();await page.getByLabel('Owner code').waitFor();await page.reload();await page.locator('tr[data-turn="00000001"]').waitFor();assert.equal(await page.getByText('Reply delta for gamma').count(),0,'reload ends private reading');
  assert.equal(errors,0);console.log(`PASS: paired per-tab private reading, redaction in the page, history plus new prompt (${promptMs}ms) and reply (${replyMs}ms) in an open tab, other tab locked, lock and reload end it.`);
 }finally{await browser.close();server.close();fs.rmSync(home,{recursive:true,force:true});}})().catch(e=>{console.error(e.message.split('\n').slice(0,4).join('\n'));process.exitCode=1;});
