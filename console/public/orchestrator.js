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
    const notes=d.gaps||[],latest=t=>Number.isFinite(Date.parse(t?.at))?Date.parse(t.at):-Infinity;
    const all=(d.turns||[]).filter(t=>t.role==='user').sort((a,b)=>latest(b)-latest(a));
    const archived=host.dataset.archived==='true',users=all.filter(t=>Boolean(t.state?.archived)===archived);
    const topics=d.topics||{},sessions=d.sessions||{};
    const members=t=>(t.sessions||[]).filter(id=>sessions[id]);
    const notice=brainfabBrief.updateNotice(d);
    const nav=add(host,'nav','','session-filters');nav.setAttribute('aria-label','Timeline views');
    const section=mode==='brief'?'brief':mode==='asks'||mode.startsWith('ask-')?'asks':mode==='sessions'||mode.startsWith('session-')?'sessions':'';
    for(const [id,title] of [['','Timeline'],['asks','By intent'],['sessions','By session']]){const a=anchor(nav,title,id);if(section===id)a.setAttribute('aria-current','page');}
    add(host,'p','Intent groups prompts by goal; session groups them by the worker assignment they were actually sent to, even if its tab later closed or reopened.','note');
    if(section!=='brief')promptActions.tools(host,all,archived,()=>{host.dataset.archived=String(!archived);paint(host,scope,d);},t=>{host.dataset.archived=String(Boolean(t.state?.archived));host.dataset.lookup=t.id;host.dataset.jump='';if(location.hash===base+'/turn-'+t.id)paint(host,scope,d);else location.hash=base+'/turn-'+t.id;},host.dataset.status==='true',()=>{host.dataset.status=String(host.dataset.status!=='true');paint(host,scope,d);},ref=>{const k=Object.keys(topics).find(k=>ref===`BF:${d.parent}:I:${k}`||ref==='intent:'+k),i=Object.keys(sessions).find(i=>ref===`BF:${d.parent}:S:${i}`||ref==='S'+i);if(!k&&!i)return false;const target=k?'ask-'+k:'session-'+i;host.dataset.selected=target;if(location.hash===base+'/'+target)paint(host,scope,d);else location.hash=base+'/'+target;return true;});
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
        const body=add(content,'button','','prompt-body prompt-open');body.type='button';body.id=li.id+'-body';body.title='Show response and prompt actions';
        const more=long?add(content,'button','','prompt-expand'):null;if(more)more.type='button';
        const panel=add(content,'section','','prompt-response');panel.id=li.id+'-response';body.setAttribute('aria-controls',panel.id);
        const show=on=>{body.textContent=on||!long?full:preview;body.setAttribute('aria-expanded',String(on));panel.hidden=!on;
          if(more){more.textContent=on?'Show less':'Read full prompt';more.setAttribute('aria-expanded',String(on));more.setAttribute('aria-controls',panel.id);}
          if(on)promptActions.details(panel,t,d,scope,()=>paint(host,scope,d));else panel.replaceChildren();};
        body.onclick=()=>show(panel.hidden);if(more)more.onclick=body.onclick;show(expanded.has(body.id)||host.dataset.lookup===t.id);if(host.dataset.status==='true')promptActions.summary(content,t,d,scope);

      }
    }
    if(section==='brief'){brainfabBrief.drawBrief(d,{view:host,add,line,disclosure,anchor,age,time,draw:()=>paint(host,scope,d)});}
    else if(section){
      const byAsk=section==='asks',prefix=byAsk?'ask-':'session-',selected=mode.startsWith(prefix)?mode.slice(prefix.length):null;
      const groups=new Map();for(const t of users){const keys=byAsk?t.topics:members(t);for(const k of keys.length?keys:['unassigned']){const key=String(k);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(t);}}
      if(!byAsk){add(host,'p','Newest linked prompt first; ties use session number. Sessions with no linked prompts come last. The Sessions tab shows worker activity and tab status instead.','note');for(const id of Object.keys(sessions))if(!groups.has(id))groups.set(id,[]);}
      const sorted=[...groups].sort(([a,x],[b,y])=>a==='unassigned'?1:b==='unassigned'?-1:latest(y[0])-latest(x[0])||(byAsk?a.localeCompare(b):Number(a)-Number(b)));
      for(const [key,items] of sorted){if(selected&&selected!==key)continue;const s=!byAsk&&sessions[key],label=key==='unassigned'?(byAsk?'Intent not categorized':'No verified worker assignment'):byAsk?topics[key]?.[0]||key:`S${key}${s?.name?' · '+s.name:''}`;
        const group=disclosure(host,`${label} · ${items.length} ${items.length===1?'prompt':'prompts'}`,prefix+key);if(selected)group.open=true;
        if(key!=='unassigned')promptActions.reference(group,`BF:${d.parent}:${byAsk?'I':'S'}:${key}`);
        if(s&&!items.length)add(group,'p','No reviewed prompt was linked to this session.','note');
        list(group,items,prefix+key+'-');}
      if(selected&&!groups.has(selected))add(host,'p','No reviewed prompts linked to this group.','note');
    }else{
      list(host,users);if(!users.length)add(host,'p',archived?'No archived prompts.':'No active prompts available.','empty');

    }
    if(section!=='brief')anchor(host,notice?'Progress and delays · changes available':'Progress and delays','brief');
    if(notes.length){const missing=users.filter(t=>t.text==null).length;
      const gaps=[!users.length?'The private prompt history is unavailable.':null,missing?`${missing} prompt${missing===1?' is':'s are'} awaiting privacy review.`:null,notes.some(n=>n.includes('routing decisions'))?'Newer session links have not been verified.':null,notes.some(n=>/missing|incomplete|unavailable/i.test(n))&&users.length?'Some source records are unavailable.':null].filter(Boolean);
      if(gaps.length)add(host,'p',gaps.join(' '),'note');}
    for(const n of host.querySelectorAll('details[id]'))if(open.has(n.id))n.open=open.get(n.id);
    if(host.dataset.selected){const selected=document.getElementById(host.dataset.selected);if(selected)selected.open=true;delete host.dataset.selected;}
    if(focusedButton)document.getElementById(focusedButton)?.focus({preventScroll:true});
    else if(bookmark){const n=[...host.querySelectorAll('a')].find(a=>a.getAttribute('href')===bookmark)||document.getElementById(bookmark)?.querySelector('summary');n?.focus({preventScroll:true});}
    if(mode.startsWith('turn-')&&host.dataset.jump!==mode){const target=document.getElementById(mode);if(target){for(let n=target.parentElement;n&&n!==host;n=n.parentElement)if(n.tagName==='DETAILS')n.open=true;target.scrollIntoView();target.tabIndex=-1;target.focus({preventScroll:true});}}
    host.dataset.jump=mode;delete host.dataset.lookup;
  }
  return async function mount(host,scope){host.dataset.scope=scope;const hash=location.hash;let s=state.get(host);if(!s){s={};state.set(host,s);add(host,'p','Loading reviewed prompts…','muted');}
    if(s.hash!==hash&&s.data){paint(host,scope,s.data);s.hash=hash;}
    if(s.loading)return;s.loading=true;
    try{const r=await fetch('/api/orchestrator?scope='+encodeURIComponent(scope),{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json();if(!host.isConnected)return;const stamp=JSON.stringify(d);if(s.stamp!==stamp||s.hash!==location.hash){paint(host,scope,d);s.data=d;s.stamp=stamp;s.hash=location.hash;}}
    catch{if(host.isConnected){s.data=null;s.stamp=null;paint(host,scope,{gaps:['Private parent unavailable. No fallback source.']});}}
    finally{s.loading=false;}
  };
})();
