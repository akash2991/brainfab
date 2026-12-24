'use strict';
if(location.pathname==='/orchestrator.html')location.replace('/#/all/orchestrator');
const brainfabTimeline=(()=>{
  const states=new WeakMap(),titles=['ID','Prompt','Status','Response','Intent ID'];
  function add(p,tag,text='',cls=''){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;p.append(e);return e;}
  function excerpt(text,max){const flat=text.replace(/\s+/g,' ').trim();return flat.length>max?(flat.slice(0,max).replace(/\s+\S*$/,'')||flat.slice(0,max))+'…':flat;}
  const display=t=>typeof t.text==='string'&&t.text?t.text:'(no text)';
  const KINDS={scheduled:['scheduled check','scheduled checks'],notification:['notification','notifications']};
  const automatic=t=>t.kind&&t.kind!=='owner';
  // Scheduled checks and notifications arrive far more often than the owner's own
  // prompts, so each run of them between two owner prompts becomes one row.
  function grouped(list){const out=[];for(const t of list){const last=out.at(-1);if(automatic(t)&&last?.group)last.group.push(t);else out.push(automatic(t)?{group:[t]}:t);}return out;}
  function groupSummary(g){const n={};for(const t of g)n[t.kind]=(n[t.kind]||0)+1;return Object.entries(n).map(([k,c])=>`${c} ${(KINDS[k]||[k,k+'s'])[c===1?0:1]}`).join(' · ');}
  function openReader(s,key){const entry=s.readers.get(key);if(!entry)return;const x=scrollX,y=scrollY,dialog=add(s.host,'dialog','','ledger-dialog');dialog.setAttribute('aria-labelledby','ledger-reader-title');
    const head=add(dialog,'div','','reader-head'),title=add(head,'h3',entry.title);title.id='ledger-reader-title';const close=add(head,'button','Close');close.type='button';close.autofocus=true;
    const body=add(dialog,'div','','reader-content');body.tabIndex=0;body.setAttribute('role','region');body.setAttribute('aria-label',entry.title+' text');
    let signature;const dismiss=()=>{if(!dialog.isConnected)return;s.reader=null;dialog.close();dialog.remove();(s.readers.get(key)?.button||s.host.querySelector('input'))?.focus({preventScroll:true});window.scrollTo({left:x,top:y,behavior:'instant'});};
    const sync=()=>{const current=s.readers.get(key);if(!current||current.parent!==entry.parent){dismiss();return;}const next=JSON.stringify(current.parts);if(signature===next)return;signature=next;body.replaceChildren();for(const [i,text] of current.parts.entries()){if(current.parts.length>1)add(body,'h4',`Reply ${i+1}`);add(body,'p',text,'ledger-text');}};
    close.onclick=dismiss;dialog.oncancel=e=>{e.preventDefault();dismiss();};dialog.onkeydown=e=>{if(e.key==='Tab'){e.preventDefault();(document.activeElement===close?body:close).focus();}};
    s.reader={sync};sync();dialog.showModal();close.focus({preventScroll:true});}
  function expandable(s,p,parts,max,key,title){const first=parts[0],short=excerpt(first,max);if(parts.length===1&&first.length<=max&&first.split('\n').length<=3){add(p,'span',first,'ledger-text');return;}
    add(p,'span',short,'ledger-preview');const more=add(p,'button',parts.length>1?`Read ${parts.length} replies`:'Read more','ledger-more');more.type='button';more.setAttribute('aria-haspopup','dialog');more.setAttribute('aria-label','Read '+title);s.readers.set(key,{button:more,parts,title,parent:s.d.parent});more.onclick=()=>openReader(s,key);}
  function intentFromHash(){const segment=location.hash.split('/')[3]||'';if(!segment.startsWith('ask-'))return '';try{return decodeURIComponent(segment.slice(4));}catch{return '';}}
  function draw(s){const {scope,d}=s;if(!s.surface){s.host.replaceChildren();s.surface=add(s.host,'div');}const host=s.surface;host.replaceChildren();const topics=d.topics||{},all=(d.turns||[]).filter(t=>t.role==='user').sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));const replies=new Map();for(const r of d.turns||[])if(r.role==='assistant'&&r.replyTo){if(!replies.has(r.replyTo))replies.set(r.replyTo,[]);replies.get(r.replyTo).push(display(r));}
    const bar=add(host,'div','','ledger-tools');const label=add(bar,'label','Search prompts'),input=add(label,'input');input.type='search';input.autocomplete='off';input.placeholder='Words or exact prompt ID';input.value=s.query;
    const clear=add(bar,'button','Clear search');clear.type='button';
    function select(title,choices,selected,change){const l=add(bar,'label',title),e=add(l,'select');e.setAttribute('aria-label',title);for(const [v,txt] of choices)add(e,'option',txt).value=v;e.value=selected;e.onchange=()=>change(e.value);return e;}
    select('Status',[['','All statuses'],...['Not assessed','Not resolved','Resolved by agent','Resolved by human'].map(x=>[x,x])],s.status,v=>{s.status=v;rows();});
    const intent=intentFromHash(),base=`#/${scope}/orchestrator`;
    select('Intent',[['','All intents'],...Object.entries(topics).map(([k,v])=>[k,v[0]])],intent,v=>{location.hash=base+(v?'/ask-'+encodeURIComponent(v):'');});
    select('Visibility',[['active','Active prompts'],['archived','Archived prompts']],s.visibility,v=>{s.visibility=v;rows();});
    select('Show',[['','Your prompts, automatic ones grouped'],['owner','Your prompts only'],['all','Every prompt']],s.show,v=>{s.show=v;rows();});
    if(intent){add(host,'h3',topics[intent]?.[0]||'Unknown intent');add(host,'p',`Parent goal · intent:${intent}. These prompts share a goal, not necessarily a ticket or worker.`,'note');}
    if(d.gaps?.some(g=>/incomplete transcript|identity mismatch|unavailable/.test(g)))add(host,'p','Part of an orchestrator transcript could not be read. Check the local source.','note');
    const msg=add(host,'p','','note');msg.setAttribute('role','status');const table=add(host,'table','','prompt-ledger');table.setAttribute('aria-label','Prompts');const head=add(add(table,'thead'),'tr');for(const title of titles)add(head,'th',title).scope='col';const body=add(table,'tbody');
    function row(t,muted){const tr=add(body,'tr');tr.dataset.turn=t.id;if(muted)tr.className='auto-row';const cells=titles.map(title=>{const td=add(tr,'td');td.dataset.column=title;return td;});
      const id=add(cells[0],'button','prompt:'+t.id,'ledger-id');id.type='button';id.title='Copy full prompt ID';id.onclick=async()=>{try{await navigator.clipboard.writeText(t.promptId);msg.textContent='Prompt ID copied.';}catch{msg.textContent=`Full prompt ID: ${t.promptId}`;}};
      if(automatic(t))add(cells[1],'span',(KINDS[t.kind]||[t.kind])[0],'tag');
      expandable(s,cells[1],[display(t)],175,'prompt-'+t.id,`full prompt · prompt:${t.id}`);
      promptActions.controls(cells[2],t,scope,rows);
      expandable(s,cells[3],replies.get(t.promptId)||['No reply yet.'],115,'response-'+t.id,`orchestrator response · prompt:${t.id}`);
      const intents=t.topics.filter(k=>Object.hasOwn(topics,k));if(!intents.length)add(cells[4],'span','Not linked','note');for(const k of intents){const a=add(cells[4],'a','intent:'+k);a.href=base+'/ask-'+encodeURIComponent(k);a.title=topics[k][0];}
      return tr;}
    function groupRow(g){const latest=g[0],key=g.at(-1).id,open=s.expanded.has(key),tr=add(body,'tr');tr.className='auto-group';tr.dataset.turn=latest.id;tr.dataset.group=key;const cells=titles.map(title=>{const td=add(tr,'td');td.dataset.column=title;return td;});
      add(cells[0],'span','prompt:'+latest.id,'ledger-id note');
      const sum=add(cells[1],'div','','auto-summary');add(sum,'span',groupSummary(g),'tag');add(sum,'span',' latest: '+excerpt(display(latest),120),'ledger-preview');
      const toggle=add(cells[1],'button',open?'Hide them':'Show each','ledger-more');toggle.type='button';toggle.setAttribute('aria-expanded',String(open));toggle.onclick=()=>{if(open)s.expanded.delete(key);else s.expanded.add(key);rows();};
      add(cells[2],'span','Automatic','note');const r=replies.get(latest.promptId);add(cells[3],'span',r?excerpt(r.at(-1),115):'No reply yet.',r?'ledger-preview':'note');
      if(open)for(const t of g)row(t,true);}
    function rows(){s.readers=new Map();const open=new Set([...body.querySelectorAll('details[open]')].map(n=>n.dataset.key));body.replaceChildren();const q=s.query.trim().toLowerCase(),fullId=/^(bf:|prompt:)/.test(q);const out=all.filter(t=>{
      if((s.visibility==='archived')!==!!t.state?.archived||s.status&&promptActions.label(t)!==s.status||intent&&!t.topics.includes(intent))return false;
      if(s.show==='owner'&&automatic(t))return false;
      if(!q)return true;if([t.id,'prompt:'+t.id,t.promptId].some(id=>id?.toLowerCase()===q))return true;return !fullId&&typeof t.text==='string'&&t.text.toLowerCase().includes(q);
    });const own=out.filter(t=>!automatic(t)).length,auto=out.length-own;
      msg.textContent=out.length?`${own} ${own===1?'prompt':'prompts'} from you${auto?` · ${auto} automatic (${groupSummary(out.filter(automatic))})`:''}${out.some(t=>!automatic(t)&&promptActions.label(t)==='Not assessed')?' · Not assessed means no decision has been recorded.':''}`:!all.length?'No orchestrator prompts found for this project yet.':s.query.trim()?'No matching prompts. Clear the search or change the filters.':'No prompts match these filters.';
      const shown=s.show===''&&!q?grouped(out):out;
      for(const t of shown){if(t.group)groupRow(t.group);else row(t,automatic(t));}
      for(const detail of body.querySelectorAll('details'))if(open.has(detail.dataset.key))detail.open=true;
      s.reader?.sync();
    }
    input.oninput=()=>{s.query=input.value;rows();};clear.onclick=()=>{s.query=input.value='';rows();input.focus();};rows();
  }
  let active;
  function disconnect(){if(active){active.stream?.close();active.stream=null;active=null;}}
  function listen(s){if(active!==s)disconnect();if(document.hidden||!s.host.isConnected||!window.EventSource)return;active=s;if(s.stream&&s.stream.readyState!==EventSource.CLOSED)return;
    const es=new EventSource('/api/orchestrator/changes?scope='+encodeURIComponent(s.scope));s.stream=es;es.onmessage=()=>{if(active!==s)return;if(!s.host.isConnected||document.hidden){disconnect();return;}refresh(s.host,s.scope,true);};}
  addEventListener('pagehide',disconnect);addEventListener('hashchange',()=>queueMicrotask(()=>{if(active&&!active.host.isConnected)disconnect();}));document.addEventListener('visibilitychange',()=>{if(document.hidden)disconnect();else{const h=document.getElementById('prompt-stream');if(h?.dataset.scope)refresh(h,h.dataset.scope);}});
  async function refresh(host,scope,fromStream=false){host.dataset.scope=scope;let s=states.get(host);if(!s){s={host,scope,query:'',visibility:'active',status:'',show:'',expanded:new Set()};states.set(host,s);add(host,'p','Loading prompts…','note');}if(s.d&&s.hash!==location.hash){draw(s);s.hash=location.hash;}listen(s);if(s.busy){if(fromStream)s.again=true;return;}s.busy=true;
    try{const r=await fetch('/api/orchestrator?scope='+encodeURIComponent(scope),{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json();
      const stamp=JSON.stringify(d);if(host.isConnected&&(s.stamp!==stamp||s.hash!==location.hash)){const focused=host.querySelector('input[type=search]')===document.activeElement,open=[...host.querySelectorAll('details[open]')].map(n=>n.dataset.key);s.d=d;s.stamp=stamp;s.hash=location.hash;draw(s);for(const n of host.querySelectorAll('details'))if(open.includes(n.dataset.key))n.open=true;if(focused)host.querySelector('input[type=search]').focus({preventScroll:true});}}
    catch{if(host.isConnected){s.stamp=null;s.d={};draw(s);}}finally{s.busy=false;if(s.again&&host.isConnected&&!document.hidden){s.again=false;queueMicrotask(()=>refresh(host,scope));}}}
  return refresh;
})();
