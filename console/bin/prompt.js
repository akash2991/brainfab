#!/usr/bin/env node
'use strict';
const state=require('../lib/prompt-state'),{capture}=require('../lib/orchestrator');
async function main(){const [action,id]=process.argv.slice(2);if(action==='lookup'&&id){const url=new URL('http://127.0.0.1:4517/api/orchestrator/lookup');url.searchParams.set('ref',id);const r=await fetch(url,{redirect:'error'});if(!r.ok)throw Error('Prompt not found, or console unavailable.');const result=await r.json();console.log(JSON.stringify(result,null,2));return;}
 const config=process.env.FACTORY_PRIVATE_PARENT;if(!config)throw Error('Set FACTORY_PRIVATE_PARENT to the local owner-only manifest.');
 const d=capture(config);if(action==='resolve-agent'&&id){const result=state.withStore(config,true,db=>{state.overlay(d,db);const {prompt}=state.lookup(d,id);return state.mutate(db,d,id,'resolve','agent',prompt.state.revision);});console.log(JSON.stringify(result));return;}
 throw Error('Usage: node console/bin/prompt.js lookup <BF:…|intent:key|S9> | resolve-agent <BF:…>');}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
