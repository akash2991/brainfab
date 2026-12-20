#!/usr/bin/env node
'use strict';
const state=require('../lib/prompt-state'),{capture}=require('../lib/orchestrator');
async function main(){const [action,id]=process.argv.slice(2);if(action==='lookup'&&id){const url=new URL('http://127.0.0.1:4517/api/orchestrator/lookup');url.searchParams.set('ref',id);const r=await fetch(url,{redirect:'error'});if(!r.ok)throw Error('Prompt not found in the active private parent, or console unavailable.');const result=await r.json();console.log(JSON.stringify(result,null,2));return;}
 const config=process.env.FACTORY_PRIVATE_PARENT;if(!config)throw Error('Set FACTORY_PRIVATE_PARENT to the reviewed owner-only manifest.');
 const d=capture(config);if(action==='pair'){if(!process.stdout.isTTY)throw Error('Run pair in your local interactive terminal.');console.log('Single-use owner code (2 minutes; paste into this console tab only):',state.withStore(config,true,db=>state.grant(db,'pair',d.parent)));return;}
 if(action==='resolve-agent'&&id){const result=state.withStore(config,true,db=>{state.overlay(d,db);const {prompt}=state.lookup(d,id);return state.mutate(db,d,id,'resolve','agent',prompt.state.revision);});console.log(JSON.stringify(result));return;}
 throw Error('Usage: node console/bin/prompt.js lookup <BF:…|intent:key|S9> | pair | resolve-agent <BF:…>');}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
