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
  const dayFormat=new Intl.DateTimeFormat(undefined,{dateStyle:'long'}),clockFormat=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});
  function paint(host,scope,d){
    const mode=location.hash.split('/')[3]||'',base=`#/${scope}/orchestrator`;
    const focus=document.activeElement,bookmark=host.contains(focus)?focus.getAttribute('href')||focus.closest('details')?.id:null;
    const open=new Map([...host.querySelectorAll('details[id]')].map(n=>[n.id,n.open]));
    const expanded=new Set([...host.querySelectorAll('button[aria-expanded="true"]')].map(b=>b.id));
    const focusedButton=focus?.tagName==='BUTTON'?focus.id:null;
    host.replaceChildren();
    const anchor=(p,title,id)=>{const e=add(p,'a',title);e.href=base+(id?'/'+encodeURIComponent(id):'');return e;};
    const notes=d.gaps||[],rows=[...(d.turns||[])].sort((a,b)=>(Date.parse(a.at)||Infinity)-(Date.parse(b.at)||Infinity));
    const users=rows.filter(t=>t.role==='user'),updates=rows.filter(t=>t.role==='assistant');
    const topics=d.topics||{},routes=d.routes||{},sessions=d.sessions||{};
    const members=t=>[...new Set(t.topics.flatMap(k=>(topics[k]?.[1]||[]).map(i=>routes[i]?.session)).filter(id=>id!=null))];
    const notice=brainfabBrief.updateNotice(d);
    const options=disclosure(host,'View options','timeline-options');
    const nav=add(options,'nav','','session-filters');nav.setAttribute('aria-label','Timeline views');
    const section=mode==='brief'?'brief':mode==='asks'||mode.startsWith('ask-')?'asks':mode==='sessions'||mode.startsWith('session-')?'sessions':'';
    for(const [id,title] of [['','Timeline'],['asks','By ask'],['sessions','By session'],['brief','Outcome brief']]){const a=anchor(nav,title,id);if(section===id)a.setAttribute('aria-current','page');}
    if(section)options.open=true;
    if(notice)anchor(options,notice,'brief');
    function list(p,items,prefix=''){
      let lastDay='',ul;
      for(const t of items){
        const dt=new Date(t.at),valid=Number.isFinite(dt.getTime()),day=valid?dayFormat.format(dt):'Date unavailable';
        if(day!==lastDay){add(p,'h3',day,'prompt-day');ul=add(p,'ol','','prompt-list');lastDay=day;}
        const li=add(ul,'li');li.dataset.turn=t.id;li.id=prefix+'turn-'+t.id;
        const at=add(li,'time',valid?clockFormat.format(dt):'—','prompt-time');if(valid)at.dateTime=t.at;
        const content=add(li,'div','','prompt-content'),full=t.text??'Text unavailable.';
        const compact=full.replace(/\s+/g,' ').trim(),long=compact.length>180||full.split('\n').length>5;
        const preview=compact.length>180?(compact.slice(0,180).replace(/\s+\S*$/,'')||compact.slice(0,180))+'…':compact;
        const body=add(content,'p',long?preview:full,'prompt-body');body.id=li.id+'-body';
        if(long){const b=add(content,'button','','prompt-expand');b.type='button';b.id=li.id+'-expand';b.setAttribute('aria-controls',body.id);
          const show=on=>{body.textContent=on?full:preview;b.textContent=on?'Show less':t.role==='user'?'Read full prompt':'Read full update';b.setAttribute('aria-expanded',String(on));};
          b.onclick=()=>show(b.getAttribute('aria-expanded')!=='true');show(expanded.has(b.id));}
        if(prefix)anchor(content,'Original prompt','turn-'+t.id);
      }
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
    if(notes.length){const missing=users.filter(t=>t.text==null).length,other=updates.filter(t=>t.text==null).length;
      const gaps=[!rows.length?'The private conversation is unavailable.':null,missing?`${missing} prompt${missing===1?' is':'s are'} awaiting privacy review.`:null,other?`${other} assistant updates are awaiting review.`:null,notes.some(n=>n.includes('routing decisions'))?'Newer session links have not been verified.':null,notes.some(n=>/missing|incomplete|unavailable/i.test(n))&&rows.length?'Some source records are unavailable.':null];
      add(host,'p',gaps.filter(Boolean).join(' ')||'Some history is unavailable.','note');}
    for(const n of host.querySelectorAll('details[id]'))if(open.has(n.id))n.open=open.get(n.id);
    if(focusedButton)document.getElementById(focusedButton)?.focus({preventScroll:true});
    else if(bookmark){const n=[...host.querySelectorAll('a')].find(a=>a.getAttribute('href')===bookmark)||document.getElementById(bookmark)?.querySelector('summary');n?.focus({preventScroll:true});}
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
