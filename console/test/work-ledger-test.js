'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {workLedger,projectMap}=require('../lib/work-ledger');
const factories=[{id:'agent-skills',brain:true,langfuseProject:'agent-skills'},{id:'f',langfuseProject:'freedo'}];
test('one work row per scoped run; distinct generation prices only, unknown and unattributed retained',()=>{
  const now=Date.now();
  const row=(id,cost,runId='r',projectName='brainfab')=>({id,startTime:new Date(now).toISOString(),type:'GENERATION',metadata:{runId,projectName},totalCost:cost});
  const rows=[row('a',99),row('a',2),row('b',3),row('c',null),row('d',0,'other'),row('e',7,null),row('f',null,'no-price'),row('g',4,'r','Freedo'),{...row('h',100),type:'AGENT'},{...row('i',100),startTime:new Date(now-8*864e5).toISOString()}];
  const result=workLedger(factories,rows,now);
  assert.deepEqual(result['agent-skills'].map(r=>[r.cost,r.calls,r.unpriced,r.unattributed]),[[5,3,1,false],[0,1,0,false],[7,1,0,true],[null,1,1,false]]);
  assert.equal(result.f[0].cost,4);
});
test('explicit project names win; ambiguous case variants do not join',()=>{
  const map=projectMap([...factories,{id:'other',langfuseProject:'brainfab'},{id:'second',langfuseProject:'Freedo'}],['brainfab','FREEDO']);
  assert.equal(map.get('brainfab'),'other'); assert.equal(map.has('FREEDO'),false);
});
