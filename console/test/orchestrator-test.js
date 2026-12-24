'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {serve}=require('../server');
test('private timeline refuses cross-origin access and does not guess a project',async t=>{
 const old=process.env.FACTORY_PRIVATE_PARENT;delete process.env.FACTORY_PRIVATE_PARENT;
 t.after(()=>{if(old!==undefined)process.env.FACTORY_PRIVATE_PARENT=old;});
 const server=await serve({port:0});t.after(()=>server.close());
 const url=`http://127.0.0.1:${server.address().port}/api/orchestrator`;
 for(const headers of [{Origin:'http://other.invalid'},{'Sec-Fetch-Site':'cross-site'}])assert.equal((await fetch(url,{headers})).status,403);
 const r=await fetch(url);assert.equal(r.headers.get('cache-control'),'no-store');assert.deepEqual(Object.keys(await r.json()),['gaps']);
});

test('every route refuses a foreign Host (DNS rebinding), forwarding and cross-site fetches, not only the orchestrator',async t=>{
 const http=require('node:http'),server=await serve({port:0});t.after(()=>server.close());const port=server.address().port;
 const status=(p,headers)=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port,path:p,headers},r=>{r.resume();resolve(r.statusCode);}).on('error',reject));
 for(const p of ['/api/snapshot?fresh','/api/ui-version','/','/app.js','/api/orchestrator'])for(const headers of [{Host:'rebind.example:'+port},{'X-Forwarded-For':'1.2.3.4'},{'Sec-Fetch-Site':'cross-site'},{Origin:'http://rebind.example'}])assert.equal(await status(p,headers),403,p+' '+JSON.stringify(headers));
 assert.equal(await status('/api/ui-version',{}),200);
});
