'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {attachUsage,projectMap}=require('../lib/work-usage');
const factories=[{id:'agent-skills',brain:true,langfuseProject:'agent-skills'},{id:'f',langfuseProject:'freedo'}];
test('direct generations only; dedupe by observation and retain measured zero and missing price',()=>{
  const now=Date.now();
  const row=(id,cost,session='a',harness='pi',projectName='agent-skills')=>({id,startTime:new Date(now).toISOString(),metadata:{nativeSessionId:session,harness,projectName},totalCost:cost,totalUsage:10});
  const generations=[row('a',99),row('a',2),row('b',3),row('c',null),row('d',0,'b'),row('e',7,null),row('f',null,'c'),row('g',4,'a','pi','freedo'),row('h',100,'a','other'),{...row('i',100),startTime:new Date(now-8*864e5).toISOString()}];
  const rows=['a','b','c','d'].map(session=>({session,harness:'pi'}));
  attachUsage({ok:true,perFactory:{'agent-skills':rows},windowDays:7},{ok:true,generations,projectIds:projectMap(factories,['agent-skills','freedo'])},now);
  assert.equal(rows[0].usage.calls,3); assert.equal(rows[0].usage.tokens,30); assert.equal(rows[0].usage.cost,5); assert.equal(rows[0].usage.unpriced,1);
  assert.equal(rows[1].usage.cost,0); assert.equal(rows[2].usage.cost,null); assert.equal(rows[3].usage,undefined);
});
test('explicit project names win; ambiguous case variants do not join',()=>{
  const map=projectMap([...factories,{id:'other',langfuseProject:'brainfab'},{id:'second',langfuseProject:'Freedo'}],['brainfab','FREEDO']);
  assert.equal(map.get('brainfab'),'other'); assert.equal(map.has('FREEDO'),false);
});
