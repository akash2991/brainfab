'use strict';
const fs=require('node:fs'),path=require('node:path'),{digest}=require('./orchestrator');
let clients=0;
// Loopback/Host/Origin/scope checks run in server.js + prompt-api.js first. Send
// invalidations only, never source text or file paths. No polling or snapshot job.
function subscribe(config,root,res,read){if(clients>=12)throw Object.assign(Error('Too many local timeline readers'),{status:429});let file=null;
 const current=()=>{let pinned;const d=read(config,root,{watchTarget:f=>{pinned=f;}});if(!pinned||file&&file!==pinned)throw Error('Pinned parent unavailable');file=pinned;return digest(JSON.stringify([d.parent,d.turns.map(t=>[t.id,t.role,t.visibility,t.text,t.replyTo])]));};
 let stamp=current(),timer,closed=false;const watchers=[];const cleanup=()=>{if(closed)return;closed=true;clearTimeout(timer);for(const w of watchers)w.close();clients--;};
 const emit=()=>{if(!res.destroyed)res.write('data: refresh\n\n');};const changed=()=>{if(closed||timer)return;timer=setTimeout(()=>{timer=null;try{const next=current();if(next!==stamp){stamp=next;emit();}}catch{emit();res.end();cleanup();}},45);timer.unref();};
 const reset=()=>{if(!closed){emit();res.end();cleanup();}};clients++;
 try{watchers.push(fs.watch(file,{persistent:false},event=>event==='rename'?reset():changed()));watchers.push(fs.watch(path.dirname(config),{persistent:false},(_,name)=>{if(!name||String(name)===path.basename(config))changed();}));for(const w of watchers)w.on('error',reset);
 res.on('close',cleanup);res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'});res.write('retry: 1000\n\n');emit();changed();}catch(e){cleanup();throw e;}}
module.exports={subscribe};
