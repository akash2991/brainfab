'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {usage} = require('../lib/usage');
test('skill presence is distinct per run; invocation and calls are independent',()=>{
  const metadata={runId:'r',ticketId:'FAC-67',skillsLoaded:['example'],toolName:'read'};
  const rows=[{type:'AGENT',metadata},{type:'TOOL',metadata},{type:'TOOL',metadata},
    {type:'GENERATION',metadata:{...metadata,runId:'r2',skillsInvoked:['another']}}];
  assert.deepEqual(usage(rows),[{ticket:'FAC-67',runs:2,loaded:[['example',2]],invoked:[['another',1]],tools:[['read',2]],unscoped:0}]);
});
test('ambiguous attribution and missing run IDs cannot create ticket skill counts',()=>{
  const rows=['FAC-67','FAC-68'].map(ticketId=>({metadata:{ticketId,runId:'x',skillsLoaded:['example']}}));
  rows.push({metadata:{skillsLoaded:['example']}});
  assert.deepEqual(usage(rows),[{ticket:null,runs:1,loaded:[['example',1]],invoked:[],tools:[],unscoped:1}]);
});
