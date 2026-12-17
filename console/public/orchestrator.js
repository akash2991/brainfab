'use strict';
// The old URL is only a bookmark adapter; there is exactly one console shell.
if(location.pathname==='/orchestrator.html'){
  const old=location.hash.slice(1);
  location.replace('/#/all/orchestrator'+(/^(brief|asks|sessions|session-\d+|turn-[\w-]+)$/.test(old)?'/'+old:''));
}
const brainfabTimeline=(()=>{
  const state=new WeakMap();
  const add=(p,tag,text='',cls='')=>{const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;p.append(e);return e;};
  const time=iso=>Number.isFinite(Date.parse(iso))?new Date(iso).toISOString().replace('T',' ').slice(0,19)+' UTC':'Time unavailable';
  const age=iso=>iso?ago(iso):'age unknown';
  function disclosure(p,title,id){const e=add(p,'details');e.id=id;add(e,'summary',title);return e;}
  function line(p,label,text){const e=add(p,'p');add(e,'strong',label+': ');e.append(text);}
  function paint(host,scope,d){
    const mode=location.hash.split('/')[3]||'',base=`#/${scope}/orchestrator`;
    const focus=document.activeElement,bookmark=host.contains(focus)?focus.getAttribute('href')||focus.closest('details')?.id:null;
    const open=new Map([...host.querySelectorAll('details[id]')].map(n=>[n.id,n.open]));
    host.replaceChildren();
    const anchor=(p,title,id)=>{const e=add(p,'a',title);e.href=base+(id?'/'+encodeURIComponent(id):'');return e;};
    const notes=d.gaps||[],rows=[...(d.turns||[])].sort((a,b)=>(Date.parse(a.at)||Infinity)-(Date.parse(b.at)||Infinity));
    const users=rows.filter(t=>t.role==='user'),updates=rows.filter(t=>t.role==='assistant');
    const topics=d.topics||{},routes=d.routes||{},sessions=d.sessions||{};
    const members=t=>[...new Set(t.topics.flatMap(k=>(topics[k]?.[1]||[]).map(i=>routes[i]?.session)).filter(id=>id!=null))];
    const notice=brainfabBrief.updateNotice(d);
    const nav=add(host,'nav','','session-filters');nav.setAttribute('aria-label','Timeline views');
    const section=mode==='brief'?'brief':mode==='asks'||mode.startsWith('ask-')?'asks':mode==='sessions'||mode.startsWith('session-')?'sessions':'';
    for(const [id,title] of [['','Timeline'],['asks','By ask'],['sessions','By session'],['brief','Outcome brief']]){const a=anchor(nav,title,id);if(section===id)a.setAttribute('aria-current','page');}
    const count=add(host,'p',`${users.length} user prompts · ${users.filter(t=>t.text==null).length} withheld · Oldest first · UTC`,'note');
    if(notice){count.append(' · ');anchor(count,notice,'brief');}
    function list(p,items,prefix=''){
      const ul=add(p,'ol','','prompt-list');
      for(const t of items){const li=add(ul,'li');li.dataset.turn=t.id;li.id=prefix+'turn-'+t.id;
        const meta=add(li,'div','','note');const at=add(meta,'time',time(t.at));if(t.at)at.dateTime=t.at;
        meta.append(` · ${t.role==='user'?'User prompt':'Assistant update'} · `);anchor(meta,t.id,'turn-'+t.id);
        add(li,'p',t.text??'[Text unavailable pending privacy review.]','prompt-body');
        if(t.role==='user'&&t.topics.length){const refs=disclosure(li,'Linked asks and sessions',prefix+'refs-'+t.id);const links=add(refs,'div','','prompt-links');for(const k of t.topics)if(topics[k])anchor(links,topics[k][0],'ask-'+k);for(const id of members(t))anchor(links,'S'+id,'session-'+id);}
      }
      return ul;
    }
    if(section==='brief'){brainfabBrief.drawBrief(d,{view:host,add,line,disclosure,anchor,age,time,draw:()=>paint(host,scope,d)});}
    else if(section){
      const byAsk=section==='asks',prefix=byAsk?'ask-':'session-',selected=mode.startsWith(prefix)?mode.slice(prefix.length):null;
      const groups=new Map();for(const t of users){const keys=byAsk?t.topics:members(t);for(const k of keys.length?keys:['unassigned']){const key=String(k);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(t);}}
      for(const [key,items] of groups){if(selected&&selected!==key)continue;const s=!byAsk&&sessions[key],label=key==='unassigned'?'No verified '+(byAsk?'ask':'session'):byAsk?topics[key]?.[0]||key:'S'+key;
        const group=disclosure(host,`${label} · ${items.length} prompts`,prefix+key);if(selected)group.open=true;
        if(s)line(group,'Recorded session',[s.status,s.ticket,...s.prs,s.summary].filter(Boolean).join(' · '));
        if(byAsk&&topics[key])line(group,'Routing evidence',topics[key][1].map(id=>routes[id]?`D${id} → S${routes[id].session}`:`D${id} unavailable`).join(' · ')||'No route recorded');
        list(group,items,prefix+key+'-');}
      if(selected&&!groups.has(selected))add(host,'p','No reviewed prompts linked to this group.','note');
    }else{
      list(host,users);if(!users.length)add(host,'p','No authorized prompts available.','empty');
      const assistant=disclosure(host,`Assistant updates (${updates.length})`,'assistant-updates');assistant.className='parent-updates';list(assistant,updates);
    }
    if(notes.length){const gap=disclosure(host,`Coverage notes (${notes.length})`,'timeline-gaps');for(const note of notes)add(gap,'p',note,'note');}
    for(const n of host.querySelectorAll('details[id]'))if(open.has(n.id))n.open=open.get(n.id);
    if(bookmark){const n=[...host.querySelectorAll('a')].find(a=>a.getAttribute('href')===bookmark)||document.getElementById(bookmark)?.querySelector('summary');n?.focus({preventScroll:true});}
    if(mode.startsWith('turn-')&&host.dataset.jump!==mode){const target=document.getElementById(mode);if(target){for(let n=target.parentElement;n&&n!==host;n=n.parentElement)if(n.tagName==='DETAILS')n.open=true;target.scrollIntoView();target.tabIndex=-1;target.focus({preventScroll:true});}}
    host.dataset.jump=mode;
  }
  return async function mount(host,scope){host.dataset.scope=scope;const hash=location.hash;let s=state.get(host);if(!s){s={};state.set(host,s);add(host,'p','Loading reviewed prompts…','muted');}
    if(s.hash!==hash&&s.data){paint(host,scope,s.data);s.hash=hash;}
    if(s.loading)return;s.loading=true;
    try{const r=await fetch('/api/orchestrator?scope='+encodeURIComponent(scope),{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json();if(!host.isConnected)return;const stamp=JSON.stringify(d);if(s.stamp!==stamp||s.hash!==location.hash){paint(host,scope,d);s.data=d;s.stamp=stamp;s.hash=location.hash;}}
    catch{if(host.isConnected){s.data=null;s.stamp=null;paint(host,scope,{gaps:['Private parent unavailable. No fallback source.']});}}
    finally{s.loading=false;}
  };
})();
