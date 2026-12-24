'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {displayName,grading}=require('../lib/collect/maintenance');
test('display alias leaves registered identity and consumer names intact',()=>{
  const project=Object.freeze({id:'brainfab',name:'brainfab'});
  assert.equal(displayName(project),'Brainfab');
  assert.equal(displayName({id:'agent-skills',name:'agent-skills'}),'Brainfab'); // FAC-102: the folder's name until it is renamed
  assert.equal(displayName({id:'other',name:'Example'}),'Example');
});
test('grades exclude raw evidence, inconsistent summaries and links',t=>{
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'bf-evals-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  assert.equal(grading(root),null);
  const dir=path.join(root,'evals','results');
  fs.mkdirSync(dir,{recursive:true});
  for(const total of [2,8])fs.writeFileSync(path.join(dir,`${total}.grading.json`),JSON.stringify({summary:{passed:1,failed:1,total},evidence:'excluded'}));
  fs.symlinkSync('2.grading.json',path.join(dir,'linked.grading.json'));
  assert.deepEqual(grading(root),{reports:1,passed:1,total:2,invalid:1});
});
