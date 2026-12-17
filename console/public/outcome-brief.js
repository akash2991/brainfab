'use strict';
const brainfabBrief=(()=>{
// One private browser baseline per parent; persist only opaque revision stamps.
let visitKey='',baseline=null,observed=null,firstVisit=false,ephemeral=false;
function trackBrief(d){
 if(!d.parent||!d.brief){visitKey='';baseline=observed=null;return [];}
 const key='brainfab:brief:v2:'+d.parent;
 if(key!==visitKey){visitKey=key;baseline=observed=lastRead=null;firstVisit=false;ephemeral=false;try{baseline=JSON.parse(localStorage.getItem(key));}catch{ephemeral=true;}}
 const next=Object.fromEntries(d.brief.map(r=>[r.key,r.revs]));
 if(!baseline){baseline=next;firstVisit=true;saveBrief(next);}else if(!observed){firstVisit=false;}
 observed=next;
 return d.brief.flatMap(r=>{const old=baseline[r.key];const fields=old?Object.keys(r.revs).filter(k=>old[k]!==r.revs[k]):['new ask'];return fields.length?[{key:r.key,fields}]:[];});
}
function saveBrief(value){if(visitKey&&value)try{localStorage.setItem(visitKey,JSON.stringify(value));}catch{ephemeral=true;}}
let noticed=[],lastRead=null;
addEventListener('pagehide',()=>saveBrief(lastRead));
function updateNotice(d){noticed=trackBrief(d);const msg=noticed.length?`${noticed.length} thread${noticed.length===1?'':'s'} changed · open Brief for details.`:'';return msg;}
function drawBrief(d,{view,add,line,disclosure,anchor,age,time,draw}){const rows=d.brief||[];if(!document.hidden)lastRead=observed;if(!rows.length){add(view,'p','No verified outcome brief available.');return;}
 const done=rows.filter(r=>r.kind==='done'),unknown=rows.filter(r=>r.kind==='unknown'),waiting=rows.filter(r=>/wait|hold/.test(r.kind));
 const panel=add(view,'section','','panel');add(panel,'h2','Where things stand');add(panel,'p',`${done.length} outcomes confirmed done · ${waiting.length} waiting or held · ${rows.filter(r=>r.kind==='moving').length} in progress · ${rows.filter(r=>r.kind==='execution failure').length} failed · ${unknown.length} without a verified outcome.`);
 if(done.length)line(panel,'Delivered',done.map(r=>r.goal).slice(0,3).join(' · ')+(done.length>3?' · more below':''));
 if(waiting.length)line(panel,'Waiting',waiting.slice(0,3).map(r=>`${r.goal} (${r.kind})`).join(' · '));
 add(panel,'small','Based on reviewed requests and worker reports, not elapsed time or ticket counts.');
 const delta=add(view,'section','','panel');add(delta,'h2','Since your last visit');add(delta,'p',noticed.length?'Meaningful changes on this device:':firstVisit?'First visit on this device. Your comparison starts here.':'No new outcome, routing or checkpoint changes.');
 if(ephemeral)add(delta,'small','Browser storage unavailable; comparison lasts only for this tab.');
 let moreChanges;for(const [index,item] of noticed.entries()){if(index===3)moreChanges=disclosure(delta,`${noticed.length-3} other changed threads`,'other-changes');const r=rows.find(x=>x.key===item.key);const msg=r.stale&&item.fields.includes('checkpoint')?'checkpoint now overdue':r.changedSource&&item.fields.includes('outcome')?'new evidence needs review':item.fields.join(' + ')+' changed';add(moreChanges||delta,'p',`${r.goal}: ${msg} · ${r.kind}.`);}
 if(noticed.length){const btn=add(delta,'button','Mark changes seen');btn.id='ack-changes';btn.onclick=()=>{baseline=observed;firstVisit=false;saveBrief(observed);updateNotice(d);draw();view.tabIndex=-1;view.focus();};}
 const priority=r=>noticed.some(i=>i.key===r.key)?0:r.stale?1:r.kind==='execution failure'?2:r.human?.length?3:r.kind==='done'?4:r.kind==='moving'?5:r.kind==='unknown'?7:6;
 const ordered=[...rows].sort((a,b)=>priority(a)-priority(b)||(b.at||'').localeCompare(a.at||''));
 add(view,'h2','Thread outcomes');let extra;for(const [i,r] of ordered.entries()){
  if(i===4)extra=disclosure(view,`All other asks (${ordered.length-4})`,'brief-more');
  const n=disclosure(extra||view,`${r.goal} — ${r.stale?'overdue checkpoint · ':''}${r.kind}`,'brief-'+r.key);n.className='panel';
  if(i===0)n.open=true;
  if(r.changedSource)add(n,'small','Newer evidence is not yet reviewed; any dated achievement below is historical.');
  line(n,'Achieved',r.achieved||'Not verified.');line(n,'Outstanding',r.left||'Not verified.');
  line(n,'Last verified movement',r.movement?`${r.movement} (${r.source} · ${age(r.at)})`:r.changedSource?'Source changed; earlier assessment withheld pending review.':'No verified movement. Inactivity alone does not establish a delay.');
  if(!r.movement&&r.lastContact)line(n,'Last worker contact',`${age(r.lastContact)}; contact is not evidence of progress or failure.`);
  line(n,'Delay',r.cause||'Unknown; no cause established.');line(n,'Next checkpoint',(r.checkpoint||'Not recorded.')+(r.due?` · ${time(r.due)}${r.stale?' · overdue':''}`:' · no deadline recorded'));
  line(n,'Human decision',r.human||'No decision request evidenced.');const links=add(n,'div','','links');if(r.original)anchor(links,'Original request','turn-'+r.original);for(const id of r.linked)anchor(links,'S'+id,'session-'+id);
 }
}
return {updateNotice,drawBrief};
})();
