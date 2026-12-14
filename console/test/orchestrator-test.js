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
