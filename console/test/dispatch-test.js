'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {verifiedDispatches,digest}=require('../lib/orchestrator');
test('same intent does not assign a worker: require exact delivered dispatch for this reviewed user turn',()=>{
 const t={role:'user',text:'Fix UI',topics:['ui']},d={request:'Confirmed user request for worker',session_id:3,action:'send',outcome:'sent'};
 const note={dispatches:{9:digest(JSON.stringify([d.request,3,'send','sent']))}};
 assert.deepEqual(verifiedDispatches(t,note,{9:d}),[3]);
 for(const diff of [{request:'Another request'},{session_id:4},{outcome:'queued'},{action:'resume'}])assert.deepEqual(verifiedDispatches(t,note,{9:{...d,...diff}}),[]);
 assert.deepEqual(verifiedDispatches(t,{topics:['ui']},{9:d}),[]);assert.deepEqual(verifiedDispatches({...t,text:null},note,{9:d}),[]);
});
