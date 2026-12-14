'use strict';
const box=id=>document.getElementById(id);
function add(parent,tag,text,id){const e=document.createElement(tag);e.textContent=text;if(id)e.id=id;parent.append(e);return e;}
function link(p,id,text){add(p,'a',text).href='#'+id;}
let previous='';
async function refresh(){try{
 const r=await fetch('/api/orchestrator',{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json();const key=JSON.stringify(d)+Math.floor(Date.now()/60000);if(previous===key)return;previous=key;
 for(const k of ['gaps','sessions','topics','turns'])box(k).replaceChildren();
 for(const gap of d.gaps)add(box('gaps'),'p','Coverage gap: '+gap);
 const turns=d.turns||[],users=turns.filter(t=>t.role==='user');box('coverage').textContent=`${users.length} user turns · ${turns.length-users.length} parent updates · ${Object.keys(d.routes||{}).length} verified routes`;
 for(const [k,[title,ids,next]] of Object.entries(d.topics||{})){const p=add(box('topics'),'article','','topic-'+k);add(p,'strong',title);add(p,'p',next);for(const t of users.filter(t=>t.topics.includes(k)))link(p,t.id,t.id);if(!ids.length)add(p,'small','No worker route recorded');for(const id of ids){const route=d.routes[id];if(route)link(p,'s'+route.session,`D${id} → S${route.session} (${route.outcome})`);}}
 for(const t of turns){const p=add(box('turns'),'article','',t.id);add(p,'strong',t.role==='user'?'User request':'Parent update');add(p,'small',` · ${t.at} · ${t.id}`);add(p,'pre',t.text??'[Withheld pending review]');for(const k of t.topics)link(p,'topic-'+k,d.topics[k][0]);}
 for(const [id,s] of Object.entries(d.sessions||{})){const p=add(box('sessions'),'article','','s'+id);add(p,'strong',`S${id} · ${s.status} · ${s.ticket||'No ticket recorded'}`);add(p,'p',`${s.prs.join(', ')||'No PR in latest report'} · ${s.at||'No timestamp'}${s.at?' · '+Math.max(0,Math.floor((Date.now()-Date.parse(s.at))/60000))+' min ago':''}`);add(p,'p',s.summary||'No reviewed summary for this revision.');}
 }catch{previous='';for(const k of ['gaps','sessions','topics','turns'])box(k).replaceChildren();box('coverage').textContent='Private capture unavailable.';}}
refresh();setInterval(refresh,30000);
