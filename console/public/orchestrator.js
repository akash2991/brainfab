'use strict';
const el=id=>document.getElementById(id), view=el('view');
const size=4; let data={},previous=null,page=0;
function add(p,tag,text='',cls=''){const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;p.append(n);return n;}
function anchor(p,label,target){const n=add(p,'a',label);n.href='#'+target;return n;}
function line(p,label,value){const n=add(p,'p');add(n,'span',label+' · ','label');n.append(value);}
function disclosure(p,label,id){const n=add(p,'details');n.id=id;const s=add(n,'summary',label);s.id=id+'-toggle';return n;}
function age(at){const mins=Math.max(0,Math.floor((Date.now()-Date.parse(at))/60000));return !Number.isFinite(mins)?'age unknown':mins<1?'just now':mins<60?`${mins}m ago`:mins<1440?`${Math.floor(mins/60)}h ago`:`${Math.floor(mins/1440)}d ago`;}
function time(at){return at?`${at.slice(0,16).replace('T',' ')} UTC`:'time unknown';}
function brief(text){const sentence=text.match(/^[\s\S]+?[.!?](?=\s|$)/)?.[0]||text;return sentence.length>120?sentence.slice(0,116).replace(/\s+\S*$/,'')+'…':sentence;}
function turns(p,items,prefix){for(const t of items){const n=disclosure(p,`${t.role==='user'?'User request':'Parent update'} · ${time(t.at)} · ${t.id}`,prefix+t.id);add(n,'pre',t.text??'[Withheld pending privacy review]');}}
function session(p,id,s){const n=add(p,'article');add(n,'h2',`S${id} · ${s.status}`);line(n,'Recorded',`${time(s.at)} · ${age(s.at)}`);line(n,'Ticket / PR',[s.ticket||'No ticket recorded',...(s.prs.length?s.prs:['No reported PR'])].join(' · '));add(n,'p',s.summary||'No reviewed summary for this revision.');}
function card([key,[title,ids,next,reviewedStatus]],items){const {sessions={},routes={}}=data;
 const scoped=items.filter(t=>t.topics.includes(key)), linked=[...new Set(ids.map(i=>routes[i]?.session).filter(id=>sessions[id]))];
 const latest=linked.toSorted((a,b)=>(sessions[b].at||'').localeCompare(sessions[a].at||''))[0];const report=sessions[latest];
 const states=[...new Set(linked.map(i=>sessions[i].status))];const n=add(view,'article'),row=add(n,'div','','row');
 add(row,'h2',title);add(row,'span',reviewedStatus || (states.length?`Session${linked.length===1?'':'s'}: ${states.join(' / ')}`:'No worker route'),'badge');
 const last=scoped.at(-1);line(n,'Latest',report?`S${latest} · ${age(report.at)} · ${report.summary?brief(report.summary):'Worker linked; no reviewed update yet.'}`:last?`${last.role==='user'?'Request':'Parent update'} · ${age(last.at)} · see history below.`:'No update recorded.');
 line(n,'Next',next||'No next action recorded.');
 if(linked.length){const links=add(n,'div','','links');for(const id of linked)anchor(links,`S${id}`+(sessions[id].ticket?' · '+sessions[id].ticket:''),'session-'+id).id=`${key}-session-${id}`;}
 const evidence=disclosure(n,`History & evidence (${scoped.length} turns)`, 'topic-'+key);
 add(evidence,'small',ids.map(i=>routes[i]?`D${i} → S${routes[i].session} (${routes[i].outcome})`:`D${i}: unavailable`).join(' · ')||'No verified routing decision.');turns(evidence,scoped,key+'-');
}
function draw(restore=false){const toggles=restore?[...view.querySelectorAll('details')].map(n=>[n.id,n.open]):[];const focused=restore?document.activeElement?.id:null;
 view.replaceChildren();const section=location.hash.slice(1)||'brief';const mode=section==='history'||section.startsWith('turn-')?'history':section==='sessions'||/^session-\d+$/.test(section)?'sessions':section==='asks'?'asks':'brief';
 for(const a of document.querySelectorAll('nav a')){if(a.hash==='#'+mode)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');}
 const items=data.turns||[];if(mode==='brief'){drawBrief(data);}else if(mode==='history'){add(view,'h2','Chronological history');const one=section.startsWith('turn-');turns(view,one?items.filter(t=>t.id===section.slice(5)):items,'all-');if(one){const entry=view.querySelector('details');if(entry)entry.open=true;anchor(view,'Full chronology','history');}}
 else if(mode==='sessions'){const selected=section.match(/^session-(\d+)$/)?.[1];for(const [id,s] of Object.entries(data.sessions||{}))if(!selected||selected===id)session(view,id,s);if(selected)anchor(view,'All linked sessions','sessions').id='all-sessions';}
 else{const lastAsk=k=>items.findLast(t=>t.role==='user'&&t.topics.includes(k))?.at||'';
 const groups=Object.entries(data.topics||{}).sort(([a],[b])=>lastAsk(b).localeCompare(lastAsk(a)));page=Math.max(0,Math.min(page,Math.ceil(groups.length/size)-1));
 if(groups.length){const pager=add(view,'div','','pager');const move=(label,delta,disabled)=>{const b=add(pager,'button',label);b.id='page-'+label;b.disabled=disabled;b.onclick=()=>{page+=delta;draw();(el(b.id).disabled?el('page-'+(delta===1?'Previous':'Next')):el(b.id)).focus();};};
 move('Previous',-1,page===0);add(pager,'span',`${page*size+1}–${Math.min(groups.length,(page+1)*size)} of ${groups.length} asks · newest first`);move('Next',1,(page+1)*size>=groups.length);
 for(const group of groups.slice(page*size,(page+1)*size))card(group,items);}else add(view,'p','No reviewed asks available.');}
 for(const [id,open] of toggles){const n=el(id);if(n)n.open=open;}if(focused)el(focused)?.focus({preventScroll:true});
}
async function refresh(){try{const r=await fetch('/api/orchestrator',{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json();const key=JSON.stringify(d)+Math.floor(Date.now()/60000);if(key===previous)return;previous=key;data=d;updateNotice(d);
 el('coverage').textContent=`${Object.keys(d.topics||{}).length} grouped asks · ${Object.keys(d.sessions||{}).length} linked sessions · Project-private`;
 const g=el('gaps');g.hidden=!d.gaps?.length;g.querySelector('summary').textContent=`${d.gaps?.length||0} coverage notices`;const list=g.querySelector('ul');list.replaceChildren();for(const gap of d.gaps||[])add(list,'li',gap);draw(true);
 }catch{data={};previous=null;updateNotice(data);el('coverage').textContent='Private capture unavailable.';el('gaps').hidden=true;draw();}}
addEventListener('hashchange',()=>{draw();view.tabIndex=-1;view.focus();});refresh();setInterval(refresh,30000);
