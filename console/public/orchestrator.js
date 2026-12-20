'use strict';
if(location.pathname==='/orchestrator.html')location.replace('/#/all/orchestrator');
const brainfabTimeline=(()=>{
  const states=new WeakMap(),titles=['ID','Prompt','Status','Response','Intent ID'];
  function add(p,tag,text='',cls=''){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;p.append(e);return e;}
  function excerpt(text,max){const flat=text.replace(/\s+/g,' ').trim();return flat.length>max?(flat.slice(0,max).replace(/\s+\S*$/,'')||flat.slice(0,max))+'…':flat;}
  function expandable(p,parts,max,key){const first=parts[0],short=excerpt(first,max);if(parts.length===1&&first.length<=max&&first.split('\n').length<=3){add(p,'span',first,'ledger-text');return;}
    const details=add(p,'details');details.dataset.key=key;const summary=add(details,'summary');add(summary,'span',short,'ledger-preview');const text=parts.length>1?`Read ${parts.length} replies`:'Read more',more=add(summary,'small',text,'ledger-more');details.ontoggle=()=>{more.textContent=details.open?'Collapse':text;};for(const text of parts)add(details,'p',text,'ledger-text');}
  function intentFromHash(){const segment=location.hash.split('/')[3]||'';if(!segment.startsWith('ask-'))return '';try{return decodeURIComponent(segment.slice(4));}catch{return '';}}
  function draw(s){const {host,scope,d}=s;host.replaceChildren();const topics=d.topics||{},all=(d.turns||[]).filter(t=>t.role==='user').sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));const replies=new Map();for(const r of d.turns||[])if(r.role==='assistant'&&r.replyTo){if(!replies.has(r.replyTo))replies.set(r.replyTo,[]);replies.get(r.replyTo).push(r.text??'Reply awaiting privacy review.');}
    const bar=add(host,'div','','ledger-tools');const label=add(bar,'label','Search prompts'),input=add(label,'input');input.type='search';input.autocomplete='off';input.placeholder='Words or exact prompt ID';input.value=s.query;
    const clear=add(bar,'button','Clear search');clear.type='button';
    function select(title,choices,selected,change){const l=add(bar,'label',title),e=add(l,'select');e.setAttribute('aria-label',title);for(const [v,txt] of choices)add(e,'option',txt).value=v;e.value=selected;e.onchange=()=>change(e.value);return e;}
    select('Status',[['','All statuses'],...['Not resolved','Resolved by agent','Resolved by human'].map(x=>[x,x])],s.status,v=>{s.status=v;rows();});
    const intent=intentFromHash(),base=`#/${scope}/orchestrator`;
    select('Intent',[['','All intents'],...Object.entries(topics).map(([k,v])=>[k,v[0]])],intent,v=>{location.hash=base+(v?'/ask-'+encodeURIComponent(v):'');});
    select('Visibility',[['active','Active prompts'],['archived','Archived prompts']],s.visibility,v=>{s.visibility=v;rows();});
    if(intent){add(host,'h3',topics[intent]?.[0]||'Unknown intent');add(host,'p',`Parent goal · intent:${intent}. These prompts share a reviewed goal, not necessarily a ticket or worker.`,'note');}
    const msg=add(host,'p','','note');msg.setAttribute('role','status');const table=add(host,'table','','prompt-ledger');table.setAttribute('aria-label','Prompts');const head=add(add(table,'thead'),'tr');for(const title of titles)add(head,'th',title).scope='col';const body=add(table,'tbody');
    function rows(){const open=new Set([...body.querySelectorAll('details[open]')].map(n=>n.dataset.key));body.replaceChildren();const q=s.query.trim().toLowerCase(),fullId=/^(bf:|prompt:)/.test(q);const out=all.filter(t=>{
      if((s.visibility==='archived')!==!!t.state?.archived||s.status&&promptActions.label(t)!==s.status||intent&&!t.topics.includes(intent))return false;
      if(!q)return true;if([t.id,'prompt:'+t.id,t.promptId].some(id=>id?.toLowerCase()===q))return true;return !fullId&&typeof t.text==='string'&&t.text.toLowerCase().includes(q);
    });msg.textContent=out.length?`${out.length} ${out.length===1?'prompt':'prompts'}`:!all.length?'Private prompt history unavailable.':s.query.trim()?'No matching prompts. Clear the search or change the filters.':'No prompts match these filters.';
      for(const t of out){const tr=add(body,'tr');tr.dataset.turn=t.id;const cells=titles.map(title=>{const td=add(tr,'td');td.dataset.column=title;return td;});
        const id=add(cells[0],'button','prompt:'+t.id,'ledger-id');id.type='button';id.title='Copy full prompt ID';id.onclick=async()=>{try{await navigator.clipboard.writeText(t.promptId);msg.textContent='Prompt ID copied.';}catch{msg.textContent=`Full prompt ID: ${t.promptId}`;}};
        expandable(cells[1],[t.text??'Prompt awaiting privacy review.'],175,'prompt-'+t.id);
        promptActions.controls(cells[2],t,scope,rows);
        expandable(cells[3],replies.get(t.id)||['No verified response.'],115,'response-'+t.id);
        const intents=t.topics.filter(k=>Object.hasOwn(topics,k));if(!intents.length)add(cells[4],'span','Not linked','note');for(const k of intents){const a=add(cells[4],'a','intent:'+k);a.href=base+'/ask-'+encodeURIComponent(k);a.title=topics[k][0];}
      }
      for(const detail of body.querySelectorAll('details'))if(open.has(detail.dataset.key))detail.open=true;
    }
    input.oninput=()=>{s.query=input.value;rows();};clear.onclick=()=>{s.query=input.value='';rows();input.focus();};rows();
  }
  return async(host,scope)=>{host.dataset.scope=scope;let s=states.get(host);if(!s){s={host,scope,query:'',visibility:'active',status:''};states.set(host,s);add(host,'p','Loading reviewed prompts…','note');}if(s.d&&s.hash!==location.hash){draw(s);s.hash=location.hash;}if(s.busy)return;s.busy=true;
    try{const r=await fetch('/api/orchestrator?scope='+encodeURIComponent(scope),{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json(),stamp=JSON.stringify(d);if(host.isConnected&&(s.stamp!==stamp||s.hash!==location.hash)){const focused=host.querySelector('input[type=search]')===document.activeElement,open=[...host.querySelectorAll('details[open]')].map(n=>n.dataset.key);s.d=d;s.stamp=stamp;s.hash=location.hash;draw(s);for(const n of host.querySelectorAll('details'))if(open.includes(n.dataset.key))n.open=true;if(focused)host.querySelector('input[type=search]').focus({preventScroll:true});}}
    catch{if(host.isConnected){s.stamp=null;s.d={};draw(s);}}finally{s.busy=false;}};
})();
