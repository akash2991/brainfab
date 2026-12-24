'use strict';
if(location.pathname==='/orchestrator.html')location.replace('/#/all/orchestrator');
const brainfabTimeline=(()=>{
  const states=new WeakMap(),titles=['ID','Prompt','Status','Response','Intent ID'];
  function add(p,tag,text='',cls=''){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;p.append(e);return e;}
  function excerpt(text,max){const flat=text.replace(/\s+/g,' ').trim();return flat.length>max?(flat.slice(0,max).replace(/\s+\S*$/,'')||flat.slice(0,max))+'…':flat;}
  function display(t){return t.text??({pending:t.role==='user'?'No approved display text for this message.':'This reply has no approved display copy.',changed:'Source changed; the previous display copy is no longer valid.',withheld:'Text withheld by the local privacy review.','incomplete-review':'The saved local review contains no usable text.','no-public-text':'No public text in this message (attachments are not displayed).'})[t.visibility]??'Source text unavailable.';}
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
    // Private reading is per tab: the grant lives in page memory only and every
    // read re-sends explicit consent for this parent. Lock or reload ends it.
    const own=add(bar,'button',s.owner?'Lock private text':'Show my private text','owner-read');own.type='button';own.setAttribute('aria-pressed',String(!!s.owner));
    const ownNote=add(host,'p',s.owner?'Private reading is on in this tab only. Credentials, links, local paths, addresses, long values and code stay withheld. Reload or lock to stop.':s.ownerError||'','note owner-note');ownNote.setAttribute('role','status');if(!ownNote.textContent)ownNote.hidden=true;
    own.onclick=()=>{if(s.owner){s.owner=false;s.ownerError='';promptActions.lock();s.stamp=null;refresh(s.host,scope);return;}
      const go=()=>{s.owner=true;s.ownerError='';s.stamp=null;refresh(s.host,scope);};if(promptActions.paired()){go();return;}
      if(s.pairing?.isConnected){s.pairing.querySelector('input').focus();return;}s.pairing=promptActions.pairForm(ownNote.parentNode.insertBefore(document.createElement('div'),ownNote),scope,'Show private text',go,m=>{ownNote.hidden=false;ownNote.textContent=m;});};
    if(intent){add(host,'h3',topics[intent]?.[0]||'Unknown intent');add(host,'p',`Parent goal · intent:${intent}. These prompts share a reviewed goal, not necessarily a ticket or worker.`,'note');}
    if(d.gaps?.some(g=>g.includes('expected public turn missing')||g.includes('Incomplete transcript')))add(host,'p','Some original messages are missing from the pinned conversation. Their saved text is not a substitute. Check the local source.','note');
    const msg=add(host,'p','','note');msg.setAttribute('role','status');const table=add(host,'table','','prompt-ledger');table.setAttribute('aria-label','Prompts');const head=add(add(table,'thead'),'tr');for(const title of titles)add(head,'th',title).scope='col';const body=add(table,'tbody');
    function rows(){s.readers=new Map();const open=new Set([...body.querySelectorAll('details[open]')].map(n=>n.dataset.key));body.replaceChildren();const q=s.query.trim().toLowerCase(),fullId=/^(bf:|prompt:)/.test(q);const out=all.filter(t=>{
      if((s.visibility==='archived')!==!!t.state?.archived||s.status&&promptActions.label(t)!==s.status||intent&&!t.topics.includes(intent))return false;
      if(!q)return true;if([t.id,'prompt:'+t.id,t.promptId].some(id=>id?.toLowerCase()===q))return true;return !fullId&&typeof t.text==='string'&&t.text.toLowerCase().includes(q);
    });msg.textContent=out.length?`${out.length} ${out.length===1?'prompt':'prompts'}${out.some(t=>promptActions.label(t)==='Not assessed')?' · Not assessed means no decision has been recorded.':''}`:!all.length?'No prompt history is available for this private conversation. Check the local parent configuration.':s.query.trim()?'No matching prompts. Clear the search or change the filters.':'No prompts match these filters.';
      for(const t of out){const tr=add(body,'tr');tr.dataset.turn=t.id;const cells=titles.map(title=>{const td=add(tr,'td');td.dataset.column=title;return td;});
        const id=add(cells[0],'button','prompt:'+t.id,'ledger-id');id.type='button';id.title='Copy full prompt ID';id.onclick=async()=>{try{await navigator.clipboard.writeText(t.promptId);msg.textContent='Prompt ID copied.';}catch{msg.textContent=`Full prompt ID: ${t.promptId}`;}};
        expandable(s,cells[1],[display(t)],175,'prompt-'+t.id,`full prompt · prompt:${t.id}`);
        promptActions.controls(cells[2],t,scope,rows);
        expandable(s,cells[3],replies.get(t.id)||['No verified public response for this prompt.'],115,'response-'+t.id,`orchestrator response · prompt:${t.id}`);
        const intents=t.topics.filter(k=>Object.hasOwn(topics,k));if(!intents.length)add(cells[4],'span','Not linked','note');for(const k of intents){const a=add(cells[4],'a','intent:'+k);a.href=base+'/ask-'+encodeURIComponent(k);a.title=topics[k][0];}
      }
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
  async function refresh(host,scope,fromStream=false){host.dataset.scope=scope;let s=states.get(host);if(!s){s={host,scope,query:'',visibility:'active',status:''};states.set(host,s);add(host,'p','Loading reviewed prompts…','note');}if(s.d&&s.hash!==location.hash){draw(s);s.hash=location.hash;}listen(s);if(s.busy){if(fromStream)s.again=true;return;}s.busy=true;
    try{const r=await fetch('/api/orchestrator?scope='+encodeURIComponent(scope),{cache:'no-store'});if(!r.ok)throw Error();let d=await r.json();
      if(s.owner&&promptActions.paired()&&d.parent){try{d=await promptActions.post(scope,'owner-read',{parent:d.parent,mode:'private-history-and-future'});}catch(e){s.owner=false;s.ownerError=e.status===401?'Owner pairing expired. Showing reviewed text only.':'Private reading was refused. Showing reviewed text only.';}}
      else if(s.owner){s.owner=false;s.ownerError='Owner pairing expired. Showing reviewed text only.';}
      const stamp=JSON.stringify([s.owner,s.ownerError,d]);if(host.isConnected&&(s.stamp!==stamp||s.hash!==location.hash)){const focused=host.querySelector('input[type=search]')===document.activeElement,open=[...host.querySelectorAll('details[open]')].map(n=>n.dataset.key);s.d=d;s.stamp=stamp;s.hash=location.hash;draw(s);for(const n of host.querySelectorAll('details'))if(open.includes(n.dataset.key))n.open=true;if(focused)host.querySelector('input[type=search]').focus({preventScroll:true});}}
    catch{if(host.isConnected){s.stamp=null;s.d={};draw(s);}}finally{s.busy=false;if(s.again&&host.isConnected&&!document.hidden){s.again=false;queueMicrotask(()=>refresh(host,scope));}}}
  return refresh;
})();
