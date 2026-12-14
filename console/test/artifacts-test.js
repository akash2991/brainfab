'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {execFileSync}=require('node:child_process');
const {artifactRoutes}=require('../lib/artifact-routes'), registry=require('../lib/registry');
const html='<link rel="stylesheet" href="demo.assets/look.css"><button>Run</button><output>ready</output><script type="module" src="demo.assets/run.js"></script>';
const js="document.querySelector('button').onclick=()=>{let isolated=false;try{parent.document.title}catch{isolated=true}document.querySelector('output').textContent=isolated?'isolated':'unsafe'}";
test('committed catalog, stable viewer, scoped assets and browser boundary',async t=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'factory-artifacts-')), old=process.env.CONSOLE_HOME;process.env.CONSOLE_HOME=path.join(tmp,'registry');
 t.after(()=>{if(old===undefined)delete process.env.CONSOLE_HOME;else process.env.CONSOLE_HOME=old;fs.rmSync(tmp,{force:true,recursive:true})});
 const root=path.join(tmp,'example'); fs.mkdirSync(root); const git=(...args)=>execFileSync('git',['-C',root,...args]);git('init','-q');
 const put=(p,s)=>{fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s)};
 put('docs/demo.html',html);put('docs/demo.assets/run.js',js);put('docs/demo.assets/look.css','button{color:rgb(1,2,3)}');put('docs/private.js','unused');put('report.html','Registered');put('factory-artifacts.json',JSON.stringify({'report.html':{assets:['docs/private.js']}}));fs.symlinkSync('demo.html',path.join(root,'docs/link.html'));
 const commit=()=>{git('add','.');git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','fixture')};commit();put('docs/uncommitted.html','DRAFT');registry.register(root,{name:'example'});
 const other=path.join(tmp,'other');execFileSync('git',['clone','-q','--local',root,other]);registry.register(other,{name:'other'});
 const server=http.createServer(async(q,r)=>{if(!await artifactRoutes(q,r))r.writeHead(404).end()});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>server.close(ok)));
 const origin=`http://127.0.0.1:${server.address().port}`,get=(p,h)=>fetch(origin+p,{headers:h});const base='/artifacts/example/';
 const index=await(await get(base)).text();assert.match(index,/report.html/);assert.doesNotMatch(index,/uncommitted|link.html/);const viewer=index.match(/href="([^"]+)">docs\/demo.html/)[1];const wrapper=await(await get(viewer)).text();const frame=wrapper.match(/ src="([^"]+)"/)[1];const frameHeaders={'sec-fetch-dest':'iframe','sec-fetch-site':'same-origin'};
 assert.equal((await get(frame)).status,403);const raw=await get(frame,frameHeaders);assert.equal(await raw.text(),html);assert.match(raw.headers.get('Content-Security-Policy'),/connect-src 'none'/);
 const asset=frame.replace('demo.html','demo.assets/run.js');assert.equal(await(await get(asset,{'sec-fetch-dest':'script'})).text(),js);assert.equal((await get(frame.replace('demo.html','private.js'),{'sec-fetch-dest':'script'})).status,404);assert.equal((await get(asset.replace('/example/','/other/'),{'sec-fetch-dest':'script'})).status,404);assert.equal((await get(base,{'x-forwarded-host':'public.example'})).status,403);assert.equal((await get(base,{'sec-fetch-site':'cross-site'})).status,403);
 if(process.env.ARTIFACT_PLAYWRIGHT){const {chromium}=require(process.env.ARTIFACT_PLAYWRIGHT);const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});try{const page=await browser.newPage();await page.goto(origin+viewer);const f=page.frameLocator('iframe');await f.locator('button').click({timeout:5000});assert.equal(await f.locator('output').textContent(),'isolated');assert.equal(await f.locator('button').evaluate(b=>getComputedStyle(b).color),'rgb(1, 2, 3)')}finally{await browser.close()}}
 put('docs/demo.html','revision two');commit();assert.match(await(await get(viewer)).text(),/<iframe/);assert.equal((await get(frame,frameHeaders)).status,404);
});
