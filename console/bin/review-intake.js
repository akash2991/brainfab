#!/usr/bin/env node
'use strict';
// Local maintainer tool only. No HTTP write endpoint, transcript dump or reviewer service.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{capture}=require('../lib/orchestrator');
function run(config,action,ref,expected,input){if(!config)throw Error('Set FACTORY_PRIVATE_PARENT locally');config=path.resolve(config);const dir=path.dirname(config);
 for(const [p,isDir] of [[dir,true],[config,false]]){const s=fs.lstatSync(p);if(fs.realpathSync(p)!==p||s.uid!==process.getuid()||(s.mode&0o077)||(isDir?!s.isDirectory():!s.isFile()))throw Error('Private owner-only manifest and directory required');}
 if(!['pending','record','withhold'].includes(action))throw Error('Use pending, or record/withhold <parent UUID>:<entry ID> <expected digest>; record reads a reviewed JSON string on stdin');
 const writing=action!=='pending',lock=config+'.intake-lock';let temp;if(writing)fs.mkdirSync(lock,{mode:0o700});
 try{const original=fs.readFileSync(config,'utf8'),c=JSON.parse(original),prefix=c.parent+':',id=ref?.startsWith(prefix)?ref.slice(prefix.length):null;const notes=[];
  const copy=action==='record'?JSON.parse(input):null;if(action==='record'&&(typeof copy!=='string'||!copy.trim()))throw Error('Submit only a locally reviewed display copy as a JSON string');
  capture(config,c.root,{proposal:writing?{id,text:copy}:null,observe(n){if(['pending','local-prose','local-redacted'].includes(n.visibility))notes.push(n);}});
  if(!writing)return notes.filter(n=>n.visibility==='pending').map(n=>({ref:prefix+n.id,role:n.role,digest:n.digest}));
  const n=notes.find(x=>x.id===id);if(!n||!expected||n.digest!==expected||Object.hasOwn(c.turns,id)||action==='record'&&!n.copyMatches)throw Error('Refused: source, scope, review state or proposed redactions do not match');
  c.turns[id]={digest:expected,text:copy,topics:[]};temp=config+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(c),{mode:0o600,flag:'wx'});if(fs.readFileSync(config,'utf8')!==original)throw Error('Manifest changed; retry after checking the entry');fs.renameSync(temp,config);temp=null;return {recorded:ref};
 }finally{if(temp)fs.rmSync(temp,{force:true});if(writing)fs.rmdirSync(lock);}}
if(require.main===module){try{const [action,ref,digest]=process.argv.slice(2);console.log(JSON.stringify(run(process.env.FACTORY_PRIVATE_PARENT,action,ref,digest,action==='record'?fs.readFileSync(0,'utf8'):null)));}catch(e){console.error(e instanceof SyntaxError?'Invalid JSON input':e.message);process.exitCode=1;}}
module.exports={run};
