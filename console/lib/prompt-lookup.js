'use strict';
// A read projection of the pinned source + annotation overlay, never another ledger.
const {lookup,fault}=require('./prompt-state');
const groupRef=(d,type,key)=>`BF:${d.parent}:${type}:${key}`;
function tracking(d,t){const replies=d.turns.filter(r=>r.role==='assistant'&&r.replyTo===t.id),latest=replies.at(-1),s=t.state||{},p=t.progress,decision=s.actor&&s.decisionAt;
 return {outcome:decision?(s.resolution==='resolved'?`Resolved by ${s.actor}`:`Reopened by ${s.actor}`):p?.outcome||'No prompt-level outcome recorded',remaining:p?.remaining||'Not recorded',blocked:p?.blocked||'Not recorded',source:decision?'Explicit '+s.actor+' decision':p?'Reviewed prompt-specific update':latest?.text?'Public orchestrator reply (not a completion decision)':latest?'Public reply awaiting privacy review':'User prompt only',at:decision||p?.at||latest?.at||t.at,assignment:t.sessions.length?'Verified dispatch':t.noDispatchUntil?'Answered here; no dispatch recorded before reply':t.text==null?'Prompt text unavailable':'No verified dispatch link'};
}
function row(d,t){return {id:t.promptId,prompt:t.text,askedAt:t.at,archived:!!t.state?.archived,intents:t.topics.map(k=>({id:groupRef(d,'I',k),label:d.topics[k]?.[0]||k})),sessions:t.sessions.map(i=>({id:groupRef(d,'S',i),label:`S${i}`})),...t.tracking,ageSeconds:Number.isFinite(Date.parse(t.tracking?.at))?Math.max(0,Math.floor((Date.now()-Date.parse(t.tracking.at))/1000)):null};}
function resolve(d,ref){if(typeof ref!=='string'||ref.length>180)throw fault(404,'Unknown reference');const users=d.turns.filter(t=>t.role==='user');
 users.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));const prompt=users.find(t=>t.promptId===ref||ref==='prompt:'+t.id);if(prompt)return {kind:'prompt',reference:prompt.promptId,...row(d,prompt),...lookup(d,prompt.promptId),tracking:prompt.tracking};
 const key=Object.keys(d.topics).find(k=>ref===groupRef(d,'I',k)||ref==='intent:'+k),id=Object.keys(d.sessions).find(i=>ref===groupRef(d,'S',i)||ref===`S${i}`);
 if(key!==undefined)return {kind:'intent',reference:groupRef(d,'I',key),label:d.topics[key][0],reviewedProgress:d.brief.find(r=>r.key===key)||null,prompts:users.filter(t=>t.topics.includes(key)).map(t=>row(d,t))};
 if(id!==undefined)return {kind:'session',reference:groupRef(d,'S',id),session:d.sessions[id],prompts:users.filter(t=>t.sessions.includes(Number(id))).map(t=>row(d,t))};
 throw fault(404,'Unknown reference for this parent');}
module.exports={tracking,resolve,groupRef};
