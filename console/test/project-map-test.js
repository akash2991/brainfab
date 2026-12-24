'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {projectMap}=require('../lib/project-map');
const factories=[{id:'agent-skills',brain:true,langfuseProject:'agent-skills'},{id:'f',langfuseProject:'freedo'}];
test('explicit project names win; ambiguous case variants do not join',()=>{
  const map=projectMap([...factories,{id:'other',langfuseProject:'brainfab'},{id:'second',langfuseProject:'Freedo'}],['brainfab','FREEDO']);
  assert.equal(map.get('brainfab'),'other'); assert.equal(map.has('FREEDO'),false);
});
