'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {buildBrief}=require('../lib/outcome-brief');
const due='2026-01-01T12:00:00Z';
function sample({digest='verified',at=due,now=Date.parse(due)-1,status='open',kind='integration wait',deadline=due}={}){
 const c={topics:{ask:['Ship view',[3]]},outcomes:{ask:{source:{session:2,digest:'verified',at:due},kind,achieved:'Built',left:'Mount',cause:'Pending integration',checkpoint:'Verify mount',due:deadline}}};
 return buildBrief(c,{turns:[{id:'a',role:'user',text:'Ship',topics:['ask']}],routes:{3:{session:2}},sessions:{2:{status,at,reportedAt:at}}},{2:digest},now)[0];
}
test('only the verified outcome changes the brief; heartbeat does not',()=>{const old=sample(),beat=sample({at:'2026-01-05T00:00:00Z'});assert.equal(old.kind,'integration wait');assert.deepEqual(old.revs,beat.revs);assert.equal(old.at,beat.at);assert.notEqual(old.revs.routing,sample({status:'resolved'}).revs.routing);});
test('changed evidence withholds conclusions including cause and decision',()=>{const next=sample({digest:'new'});assert.equal(next.kind,'unknown');assert.equal(next.changedSource,true);for(const f of ['cause','human','achieved','checkpoint','at'])assert.equal(next[f],null);assert.equal(next.stale,false);});
test('one stale transition for an explicit checkpoint, never a failure or an inferred deadline',()=>{const before=sample(),after=sample({now:Date.parse(due)});assert.equal(after.stale,true);assert.equal(after.kind,'integration wait');assert.notEqual(before.revs.checkpoint,after.revs.checkpoint);assert.deepEqual(after.revs,sample({now:Date.parse(due)+86400000}).revs);assert.equal(sample({deadline:null,now:Infinity}).stale,false);assert.equal(sample({kind:'done',now:Infinity}).stale,false);});
